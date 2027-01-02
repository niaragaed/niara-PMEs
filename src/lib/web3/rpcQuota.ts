import "server-only";
import { createHmac } from "node:crypto";
import { isIP } from "node:net";
import { createAdminClient } from "@/lib/supabase/admin";
import { costOf, takeQuota } from "./rpcBudget";

// What one visitor may use through /api/rpc/sepolia. The counters are in Postgres (migration 0024)
// because each server instance only sees its own requests.
//
// Calls are what goes on to the RPC for this visitor alone, because it carries something the visitor chose.
// Reads are everything the visitor asks for, which is mostly the same for everybody and costs nobody's
// quota (publicState.ts). An event booth or an office shares one address, so the limits are for one: a
// demo of 3 hours with 30 connected wallets spends about half of CU_PER_DAY (tests/rpc-load.test.ts).
export const CU_PER_DAY = 100_000;
export const CALLS_PER_MINUTE = 600;
export const READS_PER_MINUTE = 3_000;

/** One value per visitor: an IPv4 address, or the /64 network of an IPv6 one, which a single person owns whole. */
export function visitorOf(ip: string): string | null {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip)?.[1] ?? ip;
  if (isIP(mapped) === 4) return mapped;
  if (isIP(mapped) !== 6) return null;
  const [start, end] = mapped.toLowerCase().split("%")[0].split("::");
  const first = start ? start.split(":") : [];
  const last = end ? end.split(":") : [];
  const groups = end === undefined ? first : [...first, ...Array<string>(Math.max(0, 8 - first.length - last.length)).fill("0"), ...last];
  return `${groups.slice(0, 4).map((group) => parseInt(group, 16).toString(16)).join(":")}::/64`;
}

/**
 * The visitor as it is stored: a keyed hash that changes every UTC day, so the table holds no address
 * and can't be used to follow someone from one day to the next. The key is the service role key: it
 * only exists on the server, and changing it only restarts the counters.
 */
function storedName(visitor: string): string {
  const day = new Date().toISOString().slice(0, 10);
  return createHmac("sha256", process.env.SUPABASE_SERVICE_ROLE_KEY!).update(`rpc-quota ${day} ${visitor}`).digest("hex");
}

/**
 * Counts what a visitor asks for: `reads`, or one call of `method` that goes on to the RPC, which also
 * comes out of the daily budget that all visitors share for such calls. Throws if nothing may be read (see takeQuota).
 */
export async function takeRpcQuota(ip: string | null, { reads, method }: { reads: number; method?: undefined } | { reads?: undefined; method: string }): Promise<void> {
  const visitor = ip && visitorOf(ip);
  if (!visitor) throw new Error("the request has no client address");
  if (!process.env.SUPABASE_SERVICE_ROLE_KEY) throw new Error("Missing environment variable: SUPABASE_SERVICE_ROLE_KEY");
  await takeQuota(createAdminClient(), "personal", method === undefined ? { reads } : { cu: costOf(method) }, {
    client: storedName(visitor), readsPerMinute: READS_PER_MINUTE, callsPerMinute: CALLS_PER_MINUTE, cuPerDay: CU_PER_DAY,
  });
}
