import "server-only";
import { createHmac } from "node:crypto";
import { isIP } from "node:net";
import { createAdminClient } from "@/lib/supabase/admin";

// How much of the Alchemy quota one visitor may use through /api/rpc/sepolia. The counters are in
// Postgres (migration 0024) because each server instance only sees its own requests.
//
// An open offering page reads again every 10 to 15 s: 10 to 20 calls a minute. An event booth or an
// office shares one address, so there is room for some 15 pages at once, and for 16 hours of one page.
export const CALLS_PER_MINUTE = 300;
export const CALLS_PER_DAY = 20_000;

const TIMEOUT_MS = 5_000;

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

/** Counts the calls. Throws when they couldn't be counted: the caller must then refuse them. */
export async function takeRpcQuota(ip: string | null, calls: number): Promise<"ok" | "minute" | "day"> {
  const visitor = ip && visitorOf(ip);
  if (!visitor) throw new Error("the request has no client address");
  if (!process.env.SUPABASE_SERVICE_ROLE_KEY) throw new Error("Missing environment variable: SUPABASE_SERVICE_ROLE_KEY");
  const { data, error } = await createAdminClient()
    .rpc("take_rpc_quota", { p_client: storedName(visitor), p_calls: calls, p_per_minute: CALLS_PER_MINUTE, p_per_day: CALLS_PER_DAY })
    .abortSignal(AbortSignal.timeout(TIMEOUT_MS));
  if (error) throw new Error(`take_rpc_quota: ${error.message}`);
  if (data !== "ok" && data !== "minute" && data !== "day") throw new Error("take_rpc_quota: unexpected answer");
  return data;
}
