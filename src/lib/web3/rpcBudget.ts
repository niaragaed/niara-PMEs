// What the site may spend at its Sepolia RPC in one UTC day, in the provider's compute units (CU). Each
// part of the site has a budget of its own, so visitors can use up theirs and the hourly sync still runs.
// The counters are in Postgres (migration 0024). No "server-only", so the sync's script can import it;
// the caller brings the service_role client.
import type { SupabaseClient } from "@supabase/supabase-js";
import { READS_USED_UP } from "./rpcProxyPath";

/** Alchemy's price of every method the site calls. https://www.alchemy.com/docs/reference/compute-unit-costs */
const CU = {
  eth_blockNumber: 10,
  eth_call: 26,
  eth_gasPrice: 20,
  eth_getBlockByNumber: 20,
  eth_getCode: 20,
  eth_getLogs: 60,
  eth_getTransactionByHash: 20,
  eth_getTransactionReceipt: 20,
} as const;

/** Throws for a method without a price: an uncounted read would be outside every budget. */
export function costOf(method: string): number {
  if (!Object.hasOwn(CU, method)) throw new Error(`No price for ${method}: add it to src/lib/web3/rpcBudget.ts`);
  return CU[method as keyof typeof CU];
}

export type RpcScope = "browser" | "partners" | "publication" | "sync";

const BROWSER_BUDGET = "SEPOLIA_BROWSER_CU_PER_DAY";
const DEFAULT_BROWSER_BUDGET = 150_000;
// Together, every day of a month: 25.5M CU.
const OTHER_BUDGETS = {
  /** /socios: a whole day of somebody opening it every 30 s is 334,080. */
  partners: 400_000,
  /** What an issuer's publication checks: some 150 each. */
  publication: 100_000,
  /** A normal day is some 3,000, and the catch-up after a release some 20,000. */
  sync: 200_000,
};

/** The browser's budget. Throws, without the value, if the variable isn't a whole number. */
export function browserBudget(env: Record<string, string | undefined> = process.env): number {
  const value = env[BROWSER_BUDGET]?.trim();
  if (!value) return DEFAULT_BROWSER_BUDGET;
  if (!/^\d{1,9}$/.test(value)) throw new Error(`Invalid ${BROWSER_BUDGET}: it must be a whole number of compute units, such as 150000.`);
  return Number(value);
}

const ANSWERS = ["ok", "reads", "minute", "day", "budget", "budget_first"] as const;
export type Limit = "reads" | "minute" | "day" | "budget";

/** A limit was reached. Nothing was counted, and nothing may be read. */
export class QuotaReachedError extends Error {
  /** Only for the limits that last until the next day; describeOnChainError() looks for it. */
  readonly code?: number;
  constructor(readonly limit: Limit) {
    super(limit === "budget" ? "The daily budget of Sepolia reads is used up" : `The visitor reached a limit of Sepolia reads (${limit})`);
    this.name = "QuotaReachedError";
    if (limit === "budget" || limit === "day") this.code = READS_USED_UP;
  }
}

const TIMEOUT_MS = 5_000;
const MAX_REFUSED = 10_000;
/** Who is refused until the end of the minute: a flood must not become a flood of the database. */
const refused = new Map<string, { limit: Limit; minute: number }>();

export type Visitor = { client: string; readsPerMinute: number; callsPerMinute: number; callsPerDay: number };

/**
 * Counts reads that a visitor asks for (`reads`) or one call that goes to the RPC (`cu`, its price).
 * Throws QuotaReachedError at a limit, and any other error when it couldn't be counted: in both cases
 * nothing may be read.
 */
export async function takeQuota(admin: SupabaseClient, scope: RpcScope, { cu = 0, reads = 0 }: { cu?: number; reads?: number }, visitor?: Visitor): Promise<void> {
  const minute = Math.floor(Date.now() / 60_000);
  const budget = `budget ${scope}`;
  const own = `${cu > 0 ? "calls" : "reads"} ${visitor?.client}`;
  // What is already shared costs nothing, so a limit on calls doesn't stop `reads`.
  for (const key of cu > 0 ? [budget, own] : [own]) {
    const known = refused.get(key);
    if (known?.minute === minute) throw new QuotaReachedError(known.limit);
  }

  const limit = scope === "browser" ? browserBudget() : OTHER_BUDGETS[scope];
  const { data, error } = await admin
    .rpc("take_rpc_quota", {
      p_scope: scope, p_cu: cu, p_budget: limit,
      ...(visitor && {
        p_client: visitor.client, p_reads: reads, p_calls: cu > 0 ? 1 : 0,
        p_reads_per_minute: visitor.readsPerMinute, p_calls_per_minute: visitor.callsPerMinute, p_calls_per_day: visitor.callsPerDay,
      }),
    })
    .abortSignal(AbortSignal.timeout(TIMEOUT_MS));
  if (error) throw new Error(`take_rpc_quota: ${error.message}`);
  const answer = ANSWERS.find((name) => name === data);
  if (!answer) throw new Error("take_rpc_quota: unexpected answer");
  if (answer === "ok") return;

  // The database says this to one request a day, whichever instance it reached.
  if (answer === "budget_first") console.error(`[rpc budget] "${scope}" used up its ${limit} CU of today. Its Sepolia reads are refused until 00:00 UTC.`);
  const reached = answer === "budget_first" ? "budget" : answer;
  if (refused.size >= MAX_REFUSED) refused.clear();
  refused.set(reached === "budget" ? budget : own, { limit: reached, minute });
  throw new QuotaReachedError(reached);
}

/** Pays for the calls of one request to the RPC, given its body. See src/lib/web3/serverRpc.ts. */
export type Spend = (body: string) => Promise<void>;

const priceOf = (body: string) => ([JSON.parse(body)].flat() as { method: string }[]).reduce((sum, { method }) => sum + costOf(method), 0);

/** For the server's own reads. Visitors' reads are also counted one by one: see rpcQuota.ts. */
export const spendFrom =
  (admin: SupabaseClient, scope: Exclude<RpcScope, "browser">): Spend =>
  (body) => takeQuota(admin, scope, { cu: priceOf(body) });

const SINGLE_PAYMENTS = 5;
const PACK_CU = 1_200;

/**
 * For the sync, whose calls are made one after the other. An hourly run pays for each of its few calls.
 * A catch-up makes hundreds, and a trip to the database before each one would cost it hours, so after
 * five payments it pays for twenty eth_getLogs at a time. What is left of the last pack is lost.
 */
export function spendInPacks(admin: SupabaseClient, scope: Exclude<RpcScope, "browser">): Spend {
  let payments = 0;
  let paid = 0;
  return async (body) => {
    const price = priceOf(body);
    if (paid < price) {
      const cu = payments < SINGLE_PAYMENTS ? price : Math.max(price, PACK_CU);
      await takeQuota(admin, scope, { cu });
      payments += 1;
      paid += cu;
    }
    paid -= price;
  };
}
