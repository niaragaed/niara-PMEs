// Reads the events of the OfertaCaptacao contracts from the chain. Knows nothing about the database
// (eventsStore.ts) or about when to stop (eventsSync.ts). Shared by the cron, the backfill script and
// the live part of /socios.
import type { AbiEvent } from "viem";
import { ofertaCaptacaoAbi } from "./abis/ofertaCaptacao";
import { isRangeError, type RpcReader } from "./rpcReader";

// Names checked against niara-contracts-PMEs/src/captacao/OfertaCaptacao.sol.
const EVENT_NAMES = ["Aporte", "OfertaEncerrada", "OfertaCancelada", "CotasResgatadas", "RecursosLiberados", "Reembolso"] as const;

export type OnChainEventType = (typeof EVENT_NAMES)[number];

export type OnChainEvent = {
  type: OnChainEventType;
  /** Always lowercase. */
  offeringAddress: `0x${string}`;
  investor: `0x${string}` | null;
  amountWei: bigint | null;
  shares: bigint | null;
  /** Only in `RecursosLiberados` (args.taxa): the fee transferred to protocoloWallet. */
  feeWei: bigint | null;
  txHash: `0x${string}`;
  /** Position of the log in its block. With `txHash`, the identity of the event. */
  logIndex: number;
  blockNumber: bigint;
  blockHash: `0x${string}`;
  timestamp: number;
};

const ABI_EVENTS: AbiEvent[] = EVENT_NAMES.map((eventName) => {
  const item = ofertaCaptacaoAbi.find((entry) => entry.type === "event" && entry.name === eventName);
  if (!item) throw new Error(`Event ${eventName} not found in the OfertaCaptacao ABI`);
  return item as AbiEvent;
});

/**
 * The block in which `address` got its code, by binary search with eth_getCode (about 24 calls, once
 * per offering). `null` if it had none yet at `atBlock`. `after` is a block where it had none.
 */
export async function findDeployBlock(rpc: RpcReader, address: `0x${string}`, atBlock: bigint, after = BigInt(-1)): Promise<bigint | null> {
  const hasCode = async (blockNumber: bigint) => {
    const code = await rpc.call((client) => client.getCode({ address, blockNumber }));
    return code !== undefined && code !== "0x";
  };
  if (!(await hasCode(atBlock))) return null;

  let without = after;
  let having = atBlock;
  while (having - without > BigInt(1)) {
    const middle = (without + having) / BigInt(2);
    if (await hasCode(middle)) having = middle;
    else without = middle;
  }
  return having;
}

const MAX_WINDOW = 10_000;
/** The smallest limit found so far: Alchemy, Free plan. */
const MIN_WINDOW = 10;
const FIRST_GROWTH_AFTER = 8;
const LAST_GROWTH_AFTER = 512;

/**
 * How many blocks to ask for at once. Starts at 10,000, halves when the RPC says it is too much, and
 * doubles again after some full windows in a row. If growing fails, it waits twice as long before
 * the next try: with a fixed limit, such as the Free plan's, those tries would only waste quota.
 */
export class WindowSize {
  current = MAX_WINDOW;
  #successes = 0;
  #growthAfter = FIRST_GROWTH_AFTER;
  #justGrew = false;

  /** `span` blocks were refused. False when it can't get any smaller. */
  shrink(span: number): boolean {
    if (span <= MIN_WINDOW) return false;
    if (this.#justGrew) this.#growthAfter = Math.min(LAST_GROWTH_AFTER, this.#growthAfter * 2);
    this.current = Math.max(MIN_WINDOW, Math.floor(span / 2));
    this.#successes = 0;
    this.#justGrew = false;
    return true;
  }

  succeeded(span: number): void {
    if (span < this.current) return; // cut short by the end of the range: says nothing about the limit
    if (this.#justGrew) this.#growthAfter = FIRST_GROWTH_AFTER;
    this.#justGrew = false;
    this.#successes += 1;
    if (this.current === MAX_WINDOW || this.#successes < this.#growthAfter) return;
    this.current = Math.min(MAX_WINDOW, this.current * 2);
    this.#successes = 0;
    this.#justGrew = true;
  }
}

type RawLog = {
  address: string;
  eventName?: string;
  args?: Record<string, unknown>;
  transactionHash: `0x${string}` | null;
  logIndex: number | null;
  blockNumber: bigint | null;
  blockHash: `0x${string}` | null;
  removed?: boolean;
};

/** Reads one window. Throws instead of skipping anything it can't place or understand. */
async function readWindow(rpc: RpcReader, offerings: `0x${string}`[], from: bigint, to: bigint): Promise<OnChainEvent[]> {
  const logs = (await rpc.call((client) =>
    client.getLogs({ address: offerings, events: ABI_EVENTS, fromBlock: from, toBlock: to }),
  )) as RawLog[];

  const blocks = new Map<bigint, { hash: `0x${string}`; timestamp: number }>();
  const events: OnChainEvent[] = [];
  for (const log of logs) {
    const { blockNumber, blockHash, transactionHash, logIndex } = log;
    const abiEvent = ABI_EVENTS.find(({ name }) => name === log.eventName);
    const args = log.args ?? {};
    if (
      blockNumber === null || blockHash === null || transactionHash === null || logIndex === null || log.removed ||
      blockNumber < from || blockNumber > to || !offerings.includes(log.address.toLowerCase() as `0x${string}`) ||
      !abiEvent || abiEvent.inputs.some(({ name }) => args[name ?? ""] === undefined)
    ) {
      throw new Error(`The RPC returned a log that doesn't belong to blocks ${from} to ${to}, or that can't be decoded (transaction ${transactionHash})`);
    }

    let block = blocks.get(blockNumber);
    if (!block) {
      const { hash, timestamp } = await rpc.call((client) => client.getBlock({ blockNumber }));
      block = { hash, timestamp: Number(timestamp) };
      blocks.set(blockNumber, block);
    }
    if (block.hash !== blockHash) throw new Error(`The RPC returned two versions of block ${blockNumber}`);

    events.push({
      type: log.eventName as OnChainEventType,
      offeringAddress: log.address.toLowerCase() as `0x${string}`,
      investor: (args.investidor as `0x${string}` | undefined) ?? null,
      amountWei: (args.valor as bigint | undefined) ?? (args.valorEmissor as bigint | undefined) ?? null,
      shares: (args.cotas as bigint | undefined) ?? null,
      feeWei: (args.taxa as bigint | undefined) ?? null,
      txHash: transactionHash,
      logIndex,
      blockNumber,
      blockHash,
      timestamp: block.timestamp,
    });
  }
  return events;
}

/** Reads one window with the current size, halving it for as long as the RPC says it is too much. */
async function readSized(
  rpc: RpcReader,
  size: WindowSize,
  offerings: `0x${string}`[],
  range: (blocks: bigint) => { from: bigint; to: bigint },
): Promise<{ from: bigint; to: bigint; events: OnChainEvent[] }> {
  const { from, to } = range(BigInt(size.current));
  const span = Number(to - from) + 1;
  try {
    const events = await readWindow(rpc, offerings, from, to);
    size.succeeded(span);
    return { from, to, events };
  } catch (error) {
    if (!isRangeError(error) || !size.shrink(span)) throw error;
    return readSized(rpc, size, offerings, range);
  }
}

/**
 * Reads the events of `offerings` from block `from` up to `limit` or as far as one window goes, and
 * returns where it stopped (`to`).
 */
export const readNextWindow = (rpc: RpcReader, size: WindowSize, offerings: `0x${string}`[], from: bigint, limit: bigint) =>
  readSized(rpc, size, offerings, (blocks) => {
    const last = from + blocks - BigInt(1);
    return { from, to: last < limit ? last : limit };
  });

/** The same, backwards: from block `to` down to `limit`. It stopped at `from`. */
export const readPreviousWindow = (rpc: RpcReader, size: WindowSize, offerings: `0x${string}`[], limit: bigint, to: bigint) =>
  readSized(rpc, size, offerings, (blocks) => {
    const first = to - blocks + BigInt(1);
    return { from: first > limit ? first : limit, to };
  });
