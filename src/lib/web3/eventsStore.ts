// The Supabase side of the Sepolia event sync (migration 0023). Every function throws on a database
// error: an answer that is missing rows must never look like an empty one. No "server-only", so
// scripts/backfill-onchain-cache.ts can use it; the caller brings the service_role client.
import type { SupabaseClient } from "@supabase/supabase-js";
import { configuredOfferings } from "./addresses";
import type { OnChainEvent, OnChainEventType } from "./eventsCore";

export type Cursor = { offering: `0x${string}`; lastSyncedBlock: bigint; updatedAt: string };

const PAGE = 1000;
const DATABASE_TIMEOUT_MS = 15_000;

type Page = PromiseLike<{ data: unknown[] | null; error: unknown }>;

/**
 * Every row of a query. The API cuts an answer at its own row limit without saying so, so this asks
 * for the next page until one comes back empty. The query must have a fixed order.
 */
async function readAll<Row>(page: (from: number, to: number) => Page): Promise<Row[]> {
  const rows: Row[] = [];
  for (;;) {
    const { data, error } = await page(rows.length, rows.length + PAGE - 1);
    if (error) throw error;
    if (!data) throw new Error("The database answered without data");
    if (data.length === 0) return rows;
    rows.push(...(data as Row[]));
  }
}

const timeout = () => AbortSignal.timeout(DATABASE_TIMEOUT_MS);

/**
 * The contracts of every Sepolia offering published through the site, lowercase. The addresses are
 * only written on confirmation and never change, so an offering later marked 'divergente' (its row no
 * longer matches the contract) is still included.
 */
export async function loadPublishedContracts(admin: SupabaseClient): Promise<{ offering: `0x${string}`; token: `0x${string}` | null }[]> {
  const rows = await readAll<{ contract_address: string; token_address: string | null }>((from, to) =>
    admin.from("offerings").select("id, contract_address, token_address").eq("rede", "sepolia").not("contract_address", "is", null).order("id").range(from, to).abortSignal(timeout()),
  );
  const lower = (address: string) => address.toLowerCase() as `0x${string}`;
  return rows.map((row) => ({ offering: lower(row.contract_address), token: row.token_address ? lower(row.token_address) : null }));
}

/** Every Sepolia offering of the site, lowercase: the configured ones, then the published ones. */
export async function loadSepoliaOfferings(admin: SupabaseClient): Promise<`0x${string}`[]> {
  const published = await loadPublishedContracts(admin);
  const all = [...configuredOfferings(), ...published].map(({ offering }) => offering);
  return [...new Set(all.map((address) => address.toLowerCase() as `0x${string}`))];
}

export async function loadCursors(admin: SupabaseClient): Promise<Map<`0x${string}`, Cursor>> {
  const rows = await readAll<{ offering_address: `0x${string}`; last_synced_block: number; updated_at: string }>((from, to) =>
    admin.from("onchain_cursors").select("offering_address, last_synced_block, updated_at").order("offering_address").range(from, to).abortSignal(timeout()),
  );
  return new Map(rows.map((row) => [row.offering_address, { offering: row.offering_address, lastSyncedBlock: BigInt(row.last_synced_block), updatedAt: row.updated_at }]));
}

/** Adds the cursor of a new offering. If another run already did, that one stays. */
export async function createCursor(admin: SupabaseClient, offering: `0x${string}`, deployBlock: bigint): Promise<void> {
  const { error } = await admin
    .from("onchain_cursors")
    .upsert(
      { offering_address: offering, deploy_block: Number(deployBlock), last_synced_block: Number(deployBlock) - 1 },
      { onConflict: "offering_address", ignoreDuplicates: true },
    )
    .abortSignal(timeout());
  if (error) throw error;
}

/** Another run moved a cursor first; nothing was changed. */
export class CursorMovedError extends Error {
  constructor() {
    super("Another run is saving the same blocks");
    this.name = "CursorMovedError";
  }
}

/** Saves a window's events and moves its cursors, all or nothing. Returns how many events were new. */
export async function saveWindow(admin: SupabaseClient, offerings: `0x${string}`[], from: bigint, to: bigint, events: OnChainEvent[]): Promise<number> {
  const { data, error } = await admin
    .rpc("save_onchain_window", {
      p_from: Number(from),
      p_to: Number(to),
      p_offerings: offerings,
      p_events: events.map((event) => ({
        tx_hash: event.txHash,
        log_index: event.logIndex,
        block_number: Number(event.blockNumber),
        block_hash: event.blockHash,
        block_timestamp: event.timestamp,
        offering_address: event.offeringAddress,
        event_name: event.type,
        investor: event.investor,
        amount_wei: event.amountWei?.toString() ?? null,
        shares: event.shares?.toString() ?? null,
        fee_wei: event.feeWei?.toString() ?? null,
      })),
    })
    .abortSignal(timeout());
  if (error?.code === "PT409") throw new CursorMovedError();
  if (error) throw error;
  if (typeof data !== "number") throw new Error("The database didn't confirm that the window was saved");
  return data;
}

type EventRow = {
  tx_hash: `0x${string}`;
  log_index: number;
  block_number: number;
  block_hash: `0x${string}`;
  block_timestamp: number;
  offering_address: `0x${string}`;
  event_name: OnChainEventType;
  investor: `0x${string}` | null;
  amount_wei: string | null;
  shares: string | null;
  fee_wei: string | null;
};

const toBigInt = (value: string | null) => (value === null ? null : BigInt(value));

/** Every saved event, in chain order. */
export async function loadEvents(admin: SupabaseClient): Promise<OnChainEvent[]> {
  const rows = await readAll<EventRow>((from, to) =>
    admin
      .from("onchain_events")
      .select("tx_hash, log_index, block_number, block_hash, block_timestamp, offering_address, event_name, investor, amount_wei, shares, fee_wei")
      .order("block_number")
      .order("log_index")
      .range(from, to)
      .abortSignal(timeout()),
  );
  return rows.map((row) => ({
    type: row.event_name,
    offeringAddress: row.offering_address,
    investor: row.investor,
    amountWei: toBigInt(row.amount_wei),
    shares: toBigInt(row.shares),
    feeWei: toBigInt(row.fee_wei),
    txHash: row.tx_hash,
    logIndex: row.log_index,
    blockNumber: BigInt(row.block_number),
    blockHash: row.block_hash,
    timestamp: Number(row.block_timestamp),
  }));
}
