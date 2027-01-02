// What the site may spend at its Sepolia RPC in one UTC day, in the provider's compute units (CU). Each
// part of the site has a budget of its own. Visitors can only use up "personal", the reads that carry
// something they chose: what is the same for everybody has its own budget, and so has the hourly sync.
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

/**
 * The reads that are the same for every visitor (publicState.ts), and for how long one answer serves all
 * of them. This list and the one in migration 0024 are the same: nothing that a visitor sends adds to it.
 */
export const PUBLIC_READS = {
  /** The state of every offering at once. About one Sepolia block: a newer answer would say the same. */
  offerings: { method: "eth_call", seconds: 12 },
  /** Decimals and symbols of the payment tokens: once a day, or every minute while one doesn't answer. */
  payment_tokens: { method: "eth_call", seconds: 60 },
  /** How a page notices that its transaction was mined, so it can't wait for a whole block. */
  block_number: { method: "eth_blockNumber", seconds: 6 },
  gas_price: { method: "eth_gasPrice", seconds: 30 },
} as const;
export type PublicRead = keyof typeof PUBLIC_READS;

/**
 * How often one of them may really go to the RPC in its period. Once is enough, unless the RPC fails or
 * two server instances ask at the same moment.
 */
const PUBLIC_READS_PER_PERIOD = 2;

/**
 * The most that the public reads can cost in a day, and therefore their budget: the database allows no
 * more reads than these, so no visitor can use it up. The extra period is the one that midnight cuts.
 */
export const PUBLIC_BUDGET = Object.values(PUBLIC_READS).reduce((sum, { method, seconds }) => sum + (86_400 / seconds + 1) * PUBLIC_READS_PER_PERIOD * CU[method], 0);

export type RpcScope = "public" | "personal" | "partners" | "publication" | "sync";
/** The parts of the site that read for themselves and not for a visitor. */
type ServerScope = Exclude<RpcScope, "public" | "personal">;

const PERSONAL_BUDGET = "SEPOLIA_PERSONAL_CU_PER_DAY";
const DEFAULT_PERSONAL_BUDGET = 200_000;
const SERVER_BUDGETS = {
  /** /socios: a whole day of somebody opening it every 30 s is 334,080. */
  partners: 400_000,
  /** What an issuer's publication checks: some 150 each. */
  publication: 100_000,
  /** A normal day is some 3,000, and the catch-up after a release some 20,000. */
  sync: 200_000,
};

/**
 * What all visitors together may spend on reads about themselves: a wallet, an amount, a transaction.
 * Throws, without the value, if the variable isn't a whole number.
 */
export function personalBudget(env: Record<string, string | undefined> = process.env): number {
  const value = env[PERSONAL_BUDGET]?.trim();
  if (!value) return DEFAULT_PERSONAL_BUDGET;
  if (!/^\d{1,9}$/.test(value)) throw new Error(`Invalid ${PERSONAL_BUDGET}: it must be a whole number of compute units, such as 200000.`);
  return Number(value);
}

const budgetOf = (scope: RpcScope) => (scope === "public" ? PUBLIC_BUDGET : scope === "personal" ? personalBudget() : SERVER_BUDGETS[scope]);

const ANSWERS = ["ok", "busy", "reads", "minute", "day", "budget", "budget_first"] as const;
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

/** This period's public reads were already made: the answer is in the shared cache, or about to be. */
export class AlreadyReadError extends Error {
  constructor(name: PublicRead) {
    super(`"${name}" was already read in this period`);
    this.name = "AlreadyReadError";
  }
}

const TIMEOUT_MS = 5_000;
const MAX_REFUSED = 10_000;
/** Who is refused until the end of the minute: a flood must not become a flood of the database. */
const refused = new Map<string, { limit: Limit; minute: number }>();

export type Visitor = { client: string; readsPerMinute: number; callsPerMinute: number; cuPerDay: number };

async function count(admin: SupabaseClient, name: string, args: Record<string, unknown>) {
  const { data, error } = await admin.rpc(name, args).abortSignal(AbortSignal.timeout(TIMEOUT_MS));
  if (error) throw new Error(`${name}: ${error.message}`);
  const answer = ANSWERS.find((known) => known === data);
  if (!answer) throw new Error(`${name}: unexpected answer`);
  return answer;
}

/** The database says "budget_first" to one request a day, whichever instance it reached. */
function logIfFirst(answer: (typeof ANSWERS)[number], scope: RpcScope) {
  if (answer === "budget_first") console.error(`[rpc budget] "${scope}" used up its ${budgetOf(scope)} CU of today. Its Sepolia reads are refused until 00:00 UTC.`);
}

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

  const answer = await count(admin, "take_rpc_quota", {
    p_scope: scope, p_cu: cu, p_budget: budgetOf(scope),
    ...(visitor && {
      p_client: visitor.client, p_reads: reads,
      p_reads_per_minute: visitor.readsPerMinute, p_calls_per_minute: visitor.callsPerMinute, p_cu_per_day: visitor.cuPerDay,
    }),
  });
  if (answer === "ok") return;
  if (answer === "busy") throw new Error("take_rpc_quota: unexpected answer");

  logIfFirst(answer, scope);
  const reached = answer === "budget_first" ? "budget" : answer;
  if (refused.size >= MAX_REFUSED) refused.clear();
  refused.set(reached === "budget" ? budget : own, { limit: reached, minute });
  throw new QuotaReachedError(reached);
}

/** Pays for one of the public reads, right before it goes to the RPC. Throws AlreadyReadError if this period had its reads. */
export async function takePublicRead(admin: SupabaseClient, name: PublicRead): Promise<void> {
  const { method, seconds } = PUBLIC_READS[name];
  const answer = await count(admin, "take_public_read", {
    p_name: name, p_seconds: seconds, p_reads_per_period: PUBLIC_READS_PER_PERIOD, p_cu: costOf(method), p_budget: PUBLIC_BUDGET,
  });
  if (answer === "ok") return;
  if (answer === "busy") throw new AlreadyReadError(name);
  logIfFirst(answer, "public");
  throw new QuotaReachedError("budget");
}

/** Pays for the calls of one request to the RPC, given its body. See src/lib/web3/serverRpc.ts. */
export type Spend = (body: string) => Promise<void>;

const priceOf = (body: string) => ([JSON.parse(body)].flat() as { method: string }[]).reduce((sum, { method }) => sum + costOf(method), 0);

/** For the server's own reads. Visitors' reads are also counted one by one: see rpcQuota.ts. */
export const spendFrom =
  (admin: SupabaseClient, scope: ServerScope): Spend =>
  (body) => takeQuota(admin, scope, { cu: priceOf(body) });

const SINGLE_PAYMENTS = 5;
const PACK_CU = 1_200;

/**
 * For the sync, whose calls are made one after the other. An hourly run pays for each of its few calls.
 * A catch-up makes hundreds, and a trip to the database before each one would cost it hours, so after
 * five payments it pays for twenty eth_getLogs at a time. What is left of the last pack is lost.
 */
export function spendInPacks(admin: SupabaseClient, scope: ServerScope): Spend {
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
