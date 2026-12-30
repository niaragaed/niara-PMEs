import "server-only";

// The Sepolia part of the internal /socios dashboard. It never syncs: it reads what the scheduled
// sync saved (src/lib/web3/eventsSync.ts), which only holds finalized blocks, and adds the newest
// blocks straight from the chain, marked as not final. Whatever is between the two, because the sync
// is behind, is reported in `status` so the page can say it.
import type { SupabaseClient } from "@supabase/supabase-js";
import { createAdminClient } from "@/lib/supabase/admin";
import { getOnChainAddresses } from "./addresses";
import { mockBrlAbi } from "./abis/mockBrl";
import { ofertaCaptacaoAbi } from "./abis/ofertaCaptacao";
import { type OnChainEvent, readNextWindow, WindowSize } from "./eventsCore";
import { loadCursors, loadEvents, loadSepoliaOfferings } from "./eventsStore";
import { createRpcReader } from "./rpcReader";
import { publicClient, safeErrorText } from "./serverRpc";

export type { OnChainEventType } from "./eventsCore";

/** `final: false`: from a block that isn't finalized yet, so a reorg can still remove it. */
export type ActivityEvent = OnChainEvent & { final: boolean };

export type SyncStatus = {
  /** Every offering is saved up to this block; null if none was saved yet. */
  lastSyncedBlock: number | null;
  /** When that block was saved (ISO). */
  lastSyncedAt: string | null;
  /** Finalized blocks that aren't saved, so their events are missing here; null if the chain didn't answer. */
  blocksBehind: number | null;
  /** Offerings the sync hasn't started yet. */
  offeringsNotStarted: number;
  /** False if the newest blocks couldn't be read. */
  latestRead: boolean;
};

const LATEST_BLOCKS_BUDGET_MS = 25_000;

/** The events after the finalized block. Never throws: without them the page still has the saved ones. */
async function readLatest(offerings: `0x${string}`[]): Promise<{ finalized: bigint | null; events: OnChainEvent[]; complete: boolean }> {
  let finalized: bigint | null = null;
  const events: OnChainEvent[] = [];
  try {
    const rpc = createRpcReader({ budgetMs: LATEST_BLOCKS_BUDGET_MS, paceMs: 50 });
    finalized = (await rpc.call((client) => client.getBlock({ blockTag: "finalized" }))).number;
    const head = await rpc.call((client) => client.getBlockNumber({ cacheTime: 0 }));
    const size = new WindowSize();
    for (let next = finalized + BigInt(1); next <= head; ) {
      const window = await readNextWindow(rpc, size, offerings, next, head);
      events.push(...window.events);
      next = window.to + BigInt(1);
    }
    return { finalized, events, complete: true };
  } catch (error) {
    console.error(`[socios] couldn't read the newest Sepolia blocks: ${safeErrorText(error)}`);
    return { finalized, events, complete: false };
  }
}

const eventKey = (event: OnChainEvent) => `${event.txHash}-${event.logIndex}`;

/** Throws if the database can't be read. */
export async function readOnChainActivity(admin: SupabaseClient = createAdminClient()) {
  const offerings = await loadSepoliaOfferings(admin);
  // In this order: what is saved while this runs shows up as saved, never as missing.
  const latest = offerings.length > 0 ? await readLatest(offerings) : { finalized: null, events: [], complete: true };
  const cursors = await loadCursors(admin);
  const known = new Set<string>(offerings);
  const saved = (await loadEvents(admin)).filter((event) => known.has(event.offeringAddress));

  const savedKeys = new Set(saved.map(eventKey));
  const events: ActivityEvent[] = [
    ...saved.map((event) => ({ ...event, final: true })),
    ...latest.events.filter((event) => !savedKeys.has(eventKey(event))).map((event) => ({ ...event, final: false })),
  ];

  const started = offerings.flatMap((offering) => cursors.get(offering) ?? []);
  const last = started.length > 0 ? started.reduce((a, b) => (b.lastSyncedBlock < a.lastSyncedBlock ? b : a)) : null;
  const status: SyncStatus = {
    lastSyncedBlock: last ? Number(last.lastSyncedBlock) : null,
    lastSyncedAt: last?.updatedAt ?? null,
    blocksBehind: latest.finalized === null ? null : last ? Math.max(0, Number(latest.finalized - last.lastSyncedBlock)) : 0,
    offeringsNotStarted: offerings.length - started.length,
    latestRead: latest.complete,
  };
  return { events, status, offerings };
}

export type OnChainSummary = {
  mockBrlDecimals: number;
  mockBrlSymbol: string;
  totalRaisedWei: bigint;
  uniqueWallets: number;
  feeBpsByOffering: number[];
  // The real sum of `RecursosLiberados.taxa` (mBRL actually transferred to protocoloWallet),
  // not a value projected/derived from taxaBps × raised — it only counts what has actually been
  // released on-chain via `liberarParaEmissor()`.
  feeReceivedWei: bigint;
};

/**
 * Totals of the final events, plus each offering's current taxaBps, read from the contract and never
 * assumed. An event that isn't final yet doesn't count. `null` without a configured MockBRL.
 */
export async function getSummaryOnChain(events: ActivityEvent[], offerings: `0x${string}`[]): Promise<OnChainSummary | null> {
  const addresses = getOnChainAddresses();
  if (!addresses) return null;

  // The client sends these calls together, in one HTTP request.
  const client = publicClient();
  const [mockBrlDecimals, mockBrlSymbol, feeBpsByOffering] = await Promise.all([
    client.readContract({ address: addresses.mockBrl, abi: mockBrlAbi, functionName: "decimals" }),
    client.readContract({ address: addresses.mockBrl, abi: mockBrlAbi, functionName: "symbol" }),
    Promise.all(offerings.map((address) => client.readContract({ address, abi: ofertaCaptacaoAbi, functionName: "taxaBps" }))),
  ]);

  const final = events.filter((event) => event.final);
  const investments = final.filter((event) => event.type === "Aporte");
  const sum = (values: (bigint | null)[]) => values.reduce<bigint>((total, value) => total + (value ?? BigInt(0)), BigInt(0));

  return {
    mockBrlDecimals,
    mockBrlSymbol,
    totalRaisedWei: sum(investments.map((event) => event.amountWei)),
    uniqueWallets: new Set(investments.map((event) => event.investor?.toLowerCase()).filter(Boolean)).size,
    feeBpsByOffering: feeBpsByOffering.map(Number),
    feeReceivedWei: sum(final.filter((event) => event.type === "RecursosLiberados").map((event) => event.feeWei)),
  };
}
