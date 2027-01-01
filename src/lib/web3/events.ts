import "server-only";

// The Sepolia part of the internal /socios dashboard. It never syncs. For each offering it takes from
// the database what the scheduled sync saved (src/lib/web3/eventsSync.ts), up to that offering's
// cursor, and reads the rest from the chain, from the next block to the newest one. So every block is
// on the page however long ago the last run was, unless the live read fails or reaches its bound:
// then `status.missing` says which blocks are not there.
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Abi } from "viem";
import { shared } from "@/lib/shared-cache";
import { createAdminClient } from "@/lib/supabase/admin";
import { getOnChainAddresses } from "./addresses";
import { mockBrlAbi } from "./abis/mockBrl";
import { ofertaCaptacaoAbi } from "./abis/ofertaCaptacao";
import { findDeployBlock, type OnChainEvent, readPreviousWindow, WindowSize } from "./eventsCore";
import { loadCursors, loadEvents, loadSepoliaOfferings } from "./eventsStore";
import { spendFrom } from "./rpcBudget";
import { createRpcReader } from "./rpcReader";
import { publicClient, safeErrorText, singleAttemptClient } from "./serverRpc";

export type { OnChainEventType } from "./eventsCore";

/** `final: false`: from a block that isn't finalized yet, so a reorg can still remove it. */
export type ActivityEvent = OnChainEvent & { final: boolean };

export type SyncStatus = {
  /** Every offering is saved up to this block; null if none was saved yet. */
  lastSyncedBlock: number | null;
  /** When that block was saved (ISO). */
  lastSyncedAt: string | null;
  /** The newest block of the page; null if the chain didn't answer. */
  shownUpTo: number | null;
  /**
   * Blocks that are not on the page, for at least one offering. `to` is null if the newest block is
   * unknown; `since`, the time of block `from` (ISO), is null if it couldn't be read.
   */
  missing: { from: number; to: number | null; since: string | null } | null;
  /** Offerings without a cursor whose first block wasn't found: their older blocks are missing too. */
  offeringsNotRead: number;
};

// The bound of one live read, shared by every visit of the same 30 seconds.
//
// 10,000 blocks is the widest eth_getLogs of the Alchemy Pay As You Go plan on Sepolia, so the usual
// read is a single one. It is also about 33 hours: the page stays complete through a day of failed
// hourly runs. 100 requests keeps the most expensive read at 6,000 compute units, and is enough on the
// Free plan (10 blocks per request) for the 400 or so blocks between two runs.
const CACHE_SECONDS = 30;
const MAX_BLOCKS = BigInt(10_000);
const MAX_REQUESTS = 100;
const BUDGET_MS = 30_000;

const ONE = BigInt(1);

type LiveRead = {
  finalized: bigint | null;
  head: bigint | null;
  /** Every block from here to `head` was read, for every offering that needed it. */
  readFrom: bigint | null;
  events: OnChainEvent[];
  /** The last block that didn't have to be read, for offerings the sync hasn't started. */
  starts: Record<string, bigint>;
  /** The first block that wasn't read, and its time. */
  gap: { from: bigint; since: string | null } | null;
};

/**
 * Reads backwards from the newest block to each offering's cursor, so when something stops it halfway
 * it is the oldest blocks that are missing. An RPC failure is part of the result, never thrown: it is
 * cached like any other, so visits don't pile up on an RPC that is down.
 */
async function readLive(admin: SupabaseClient, offerings: `0x${string}`[]): Promise<LiveRead> {
  const cursors = await loadCursors(admin);
  const live: LiveRead = { finalized: null, head: null, readFrom: null, events: [], starts: {}, gap: null };
  const spend = spendFrom(admin, "partners");
  const rpc = createRpcReader({ spend, budgetMs: BUDGET_MS, paceMs: 100, maxRequests: MAX_REQUESTS });
  const stopped = (error: unknown) => console.error(`[socios] couldn't read all the newest Sepolia blocks: ${safeErrorText(error)}`);

  // The last block of each offering that is in the database; null if it isn't known.
  const saved = new Map(offerings.map((offering) => [offering, cursors.get(offering)?.lastSyncedBlock ?? null]));
  const highest = (blocks: bigint[]) => blocks.reduce((a, b) => (b > a ? b : a));
  try {
    const finalized = (await rpc.call((client) => client.getBlock({ blockTag: "finalized" }))).number;
    const head = await rpc.call((client) => client.getBlockNumber({ cacheTime: 0 }));
    Object.assign(live, { finalized, head, readFrom: head + ONE });
    const floor = head > MAX_BLOCKS ? head - MAX_BLOCKS : BigInt(-1);

    for (const offering of offerings) {
      if (saved.get(offering) !== null) continue;
      if (floor >= BigInt(0) && (await rpc.call((client) => client.getCode({ address: offering, blockNumber: floor }))) !== undefined) continue;
      // Nothing can have happened before its contract existed. Without one, there is nothing to read.
      const start = ((await findDeployBlock(rpc, offering, head, floor)) ?? head + ONE) - ONE;
      saved.set(offering, start);
      live.starts[offering] = start;
    }

    const size = new WindowSize();
    for (let to = head; to > floor; ) {
      const group = offerings.filter((offering) => (saved.get(offering) ?? BigInt(-1)) < to);
      const known = group.flatMap((offering) => saved.get(offering) ?? []);
      if (group.length === 0) break;
      const window = await readPreviousWindow(rpc, size, group, highest([floor, ...known]) + ONE, to);
      live.events.push(...window.events);
      live.readFrom = window.from;
      to = window.from - ONE;
    }
  } catch (error) {
    stopped(error);
  }

  const known = [...saved.values()].filter((block) => block !== null);
  if (live.readFrom !== null && known.length > 0) {
    const from = known.reduce((a, b) => (b < a ? b : a)) + ONE;
    if (from < live.readFrom) {
      live.gap = { from, since: null };
      try {
        const { timestamp } = await singleAttemptClient(spend).getBlock({ blockNumber: from });
        live.gap.since = new Date(Number(timestamp) * 1000).toISOString();
      } catch (error) {
        stopped(error);
      }
    }
  }
  return live;
}

/** Throws if the database can't be read. */
export async function readOnChainActivity(admin: SupabaseClient = createAdminClient()) {
  const offerings = await loadSepoliaOfferings(admin);
  // The order matters when a run saves in the meantime. The cursors come after the live read, so the
  // chain part always starts at or before the block where the database part ends. The events come
  // after the cursors, so all the events up to each cursor are there.
  const live: LiveRead =
    offerings.length > 0
      ? await shared("sepolia-live", offerings, CACHE_SECONDS, () => readLive(admin, offerings))
      : { finalized: null, head: null, readFrom: null, events: [], starts: {}, gap: null };
  const cursors = await loadCursors(admin);
  const saved = await loadEvents(admin);

  // Each block of an offering comes from one side only: the database up to the cursor, the chain after
  // it. An event has one place in the list, whichever side or page repeats it.
  const known = new Set<string>(offerings);
  const inDatabase = (event: OnChainEvent) => event.blockNumber <= (cursors.get(event.offeringAddress)?.lastSyncedBlock ?? BigInt(-1));
  const events = new Map<string, ActivityEvent>();
  const add = (event: OnChainEvent, final: boolean) => {
    const key = `${event.txHash}-${event.logIndex}`;
    if (!events.has(key)) events.set(key, { ...event, final });
  };
  for (const event of saved) if (known.has(event.offeringAddress) && inDatabase(event)) add(event, true);
  for (const event of live.events) if (!inDatabase(event)) add(event, live.finalized !== null && event.blockNumber <= live.finalized);

  const started = offerings.flatMap((offering) => cursors.get(offering) ?? []);
  const last = started.length > 0 ? started.reduce((a, b) => (b.lastSyncedBlock < a.lastSyncedBlock ? b : a)) : null;

  // The first block of each offering that isn't in the database, and what the chain part doesn't cover.
  const next = offerings.map((offering) => cursors.get(offering)?.lastSyncedBlock ?? live.starts[offering] ?? null).map((block) => (block === null ? null : block + ONE));
  const uncovered = next.filter((block) => block !== null).filter((block) => live.readFrom === null || block < live.readFrom);
  const from = uncovered.length > 0 ? uncovered.reduce((a, b) => (b < a ? b : a)) : null;
  const status: SyncStatus = {
    lastSyncedBlock: last ? Number(last.lastSyncedBlock) : null,
    lastSyncedAt: last?.updatedAt ?? null,
    shownUpTo: live.head === null ? null : Number(live.head),
    missing:
      from === null
        ? null
        : { from: Number(from), to: live.readFrom === null ? null : Number(live.readFrom - ONE), since: live.gap?.from === from ? live.gap.since : null },
    offeringsNotRead: next.filter((block) => block === null).length,
  };
  return { events: [...events.values()], status };
}

export type ContractFacts = {
  mockBrlDecimals: number;
  mockBrlSymbol: string;
  feeBpsByOffering: number[];
};

/**
 * MockBRL's decimals and symbol, and each offering's current taxaBps, read from the contracts and
 * never assumed. One request, cached like the live read, failures too. `null` without a configured
 * MockBRL.
 */
export async function readContractFacts(admin: SupabaseClient = createAdminClient()): Promise<ContractFacts | null> {
  const addresses = getOnChainAddresses();
  if (!addresses) return null;
  const offerings = await loadSepoliaOfferings(admin);

  const answer = await shared("sepolia-facts", [addresses.mockBrl, ...offerings], CACHE_SECONDS, async (): Promise<{ facts?: ContractFacts; problem?: string }> => {
    try {
      const contracts: { address: `0x${string}`; abi: Abi; functionName: string }[] = [
        { address: addresses.mockBrl, abi: mockBrlAbi as Abi, functionName: "decimals" },
        { address: addresses.mockBrl, abi: mockBrlAbi as Abi, functionName: "symbol" },
        ...offerings.map((address) => ({ address, abi: ofertaCaptacaoAbi as Abi, functionName: "taxaBps" })),
      ];
      const [decimals, symbol, ...fees] = await publicClient(spendFrom(admin, "partners")).multicall({ allowFailure: false, contracts });
      return { facts: { mockBrlDecimals: Number(decimals), mockBrlSymbol: String(symbol), feeBpsByOffering: fees.map(Number) } };
    } catch (error) {
      return { problem: safeErrorText(error) };
    }
  });
  if (!answer.facts) throw new Error(answer.problem);
  return answer.facts;
}

export type OnChainSummary = ContractFacts & {
  totalRaisedWei: bigint;
  uniqueWallets: number;
  // The real sum of `RecursosLiberados.taxa` (mBRL actually transferred to protocoloWallet),
  // not a value projected/derived from taxaBps × raised — it only counts what has actually been
  // released on-chain via `liberarParaEmissor()`.
  feeReceivedWei: bigint;
};

/** Totals of the final events: one that isn't final yet doesn't count. */
export function summarize(events: ActivityEvent[], facts: ContractFacts): OnChainSummary {
  const final = events.filter((event) => event.final);
  const investments = final.filter((event) => event.type === "Aporte");
  const sum = (values: (bigint | null)[]) => values.reduce<bigint>((total, value) => total + (value ?? BigInt(0)), BigInt(0));

  return {
    ...facts,
    totalRaisedWei: sum(investments.map((event) => event.amountWei)),
    uniqueWallets: new Set(investments.map((event) => event.investor?.toLowerCase()).filter(Boolean)).size,
    feeReceivedWei: sum(final.filter((event) => event.type === "RecursosLiberados").map((event) => event.feeWei)),
  };
}
