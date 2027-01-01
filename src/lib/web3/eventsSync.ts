// The Sepolia event sync: the only code that fills onchain_events and onchain_cursors. Used by the
// scheduled route (/api/cron/sync-onchain) and by `npm run backfill:onchain`.
//
// Each offering has its own cursor, starting at its deploy block. A step reads the next window of
// the offerings that are furthest behind and saves it, events and cursors in one transaction, before
// going on. So the cursors never pass a block that wasn't saved, and a run that stops for any reason
// is continued by the next one. Only finalized blocks are saved: a reorg can't change them.
import type { SupabaseClient } from "@supabase/supabase-js";
import { findDeployBlock, readNextWindow, WindowSize } from "./eventsCore";
import { createCursor, CursorMovedError, loadCursors, loadSepoliaOfferings, saveWindow } from "./eventsStore";
import { type Spend, spendInPacks } from "./rpcBudget";
import { type Clock, createRpcReader, OutOfTimeError, type RpcReader } from "./rpcReader";
import { safeErrorText } from "./serverRpc";

/** Read, look up the blocks of the events, save: each of the three may take a full timeout (15 s). */
const WINDOW_TIME_MS = 45_000;

export type SyncReport = {
  /** True only if every offering is saved up to `finalized`. */
  ok: boolean;
  /** First and last block saved by this run; null if it saved none. */
  from: number | null;
  to: number | null;
  finalized: number | null;
  /** Blocks between the offering furthest behind and `finalized`; null if unknown. */
  blocksBehind: number | null;
  windows: number;
  newEvents: number;
  offerings: number;
  /** Why it isn't ok. Never holds a URL or a key. */
  problems: string[];
};

export type SyncOptions = {
  admin: SupabaseClient;
  /** How long the run may take. */
  budgetMs: number;
  /** What to do when another run saves the same blocks first: end this one, or carry on from there. */
  whenAnotherRunIsFaster: "stop" | "continue";
  paceMs?: number;
  /** Pays for each request; by default, the daily budget that only the sync uses. */
  spend?: Spend;
  clock?: Clock;
  onWindow?: (progress: { to: number; finalized: number; newEvents: number }) => void;
};

const min = (values: bigint[]) => values.reduce((lowest, value) => (value < lowest ? value : lowest));

const finalizedBlock = async (rpc: RpcReader) => (await rpc.call((client) => client.getBlock({ blockTag: "finalized" }))).number;

/** Never throws: whatever happens ends up in the report. */
export async function syncOnChainEvents(options: SyncOptions): Promise<SyncReport> {
  const { admin, budgetMs, whenAnotherRunIsFaster, paceMs = 250, spend = spendInPacks(admin, "sync"), clock, onWindow } = options;
  const report: SyncReport = { ok: false, from: null, to: null, finalized: null, blocksBehind: null, windows: 0, newEvents: 0, offerings: 0, problems: [] };

  try {
    const rpc = createRpcReader({ spend, budgetMs, paceMs, clock });
    const offerings = await loadSepoliaOfferings(admin);
    report.offerings = offerings.length;
    if (offerings.length === 0) throw new Error("No Sepolia offering found: NEXT_PUBLIC_OFERTAS_ONCHAIN is empty and the database has none");
    let finalized = await finalizedBlock(rpc);
    report.finalized = Number(finalized);

    // A cursor for every offering that has none yet.
    let cursors = await loadCursors(admin);
    let unknown = false;
    for (const offering of offerings) {
      if (cursors.has(offering)) continue;
      const deployBlock = await findDeployBlock(rpc, offering, finalized);
      if (deployBlock !== null) {
        await createCursor(admin, offering, deployBlock);
      } else if ((await rpc.call((client) => client.getCode({ address: offering }))) === undefined) {
        // Not just newer than the finalized block: there is nothing at this address. The others go on.
        report.problems.push(`No contract at offering address ${offering}`);
        unknown = true;
      }
    }
    cursors = await loadCursors(admin);

    const size = new WindowSize();
    for (;;) {
      const positions = offerings.flatMap((offering) => cursors.get(offering) ?? []);
      const behind = positions.filter(({ lastSyncedBlock }) => lastSyncedBlock < finalized);
      report.blocksBehind = unknown ? null : behind.length === 0 ? 0 : Number(finalized - min(behind.map((c) => c.lastSyncedBlock)));
      if (behind.length === 0) {
        // The chain moved on during a long run.
        const latest = await finalizedBlock(rpc);
        if (latest <= finalized) break;
        finalized = latest;
        report.finalized = Number(finalized);
        continue;
      }
      if (!rpc.hasTimeFor(WINDOW_TIME_MS)) throw new OutOfTimeError();

      // The offerings furthest behind, together, up to the block where the next ones join them.
      const last = min(behind.map((c) => c.lastSyncedBlock));
      const group = behind.filter((c) => c.lastSyncedBlock === last).map((c) => c.offering);
      const ahead = behind.filter((c) => c.lastSyncedBlock > last).map((c) => c.lastSyncedBlock);
      const from = last + BigInt(1);
      const { to, events } = await readNextWindow(rpc, size, group, from, min([finalized, ...ahead]));

      try {
        report.newEvents += await saveWindow(admin, group, from, to, events);
      } catch (error) {
        if (!(error instanceof CursorMovedError) || whenAnotherRunIsFaster === "stop") throw error;
        await rpc.sleep(1000 + Math.random() * 1000);
        cursors = await loadCursors(admin);
        continue;
      }
      for (const offering of group) cursors.set(offering, { ...cursors.get(offering)!, lastSyncedBlock: to });
      report.windows += 1;
      report.from = Math.min(report.from ?? Number(from), Number(from));
      report.to = Math.max(report.to ?? Number(to), Number(to));
      onWindow?.({ to: Number(to), finalized: Number(finalized), newEvents: report.newEvents });
    }
  } catch (error) {
    report.problems.push(
      error instanceof OutOfTimeError
        ? `The time budget ended; the next run continues from here${error.cause ? ` (last error: ${safeErrorText(error.cause)})` : ""}`
        : safeErrorText(error),
    );
  }

  report.ok = report.problems.length === 0;
  return report;
}
