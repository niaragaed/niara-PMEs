import "server-only";
import { createHmac } from "node:crypto";
import { isIP } from "node:net";
import { createAdminClient } from "@/lib/supabase/admin";

// What one visitor may use through /api/rpc/sepolia. The counters are in Postgres (migration 0024)
// because each server instance only sees its own requests.
//
// Calls are what goes on to the RPC and costs money. Reads are everything the visitor asks for, which is
// mostly answered from what somebody else just read (sharedReads.ts). An event booth or an office shares
// one address: 30 open offerings ask for some 300 reads a minute there, and need about 10 calls.
export const CALLS_PER_MINUTE = 300;
export const CALLS_PER_DAY = 20_000;
export const READS_PER_MINUTE = 3_000;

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

const ANSWERS = ["ok", "reads", "minute", "day"] as const;
type Answer = (typeof ANSWERS)[number];

/** The visitor reached a limit. Nothing was counted, and nothing was read. */
export class QuotaReachedError extends Error {
  constructor(readonly limit: Exclude<Answer, "ok">) {
    super(`The visitor reached the limit: ${limit}`);
    this.name = "QuotaReachedError";
  }
}

/** Refused until the end of the minute, by visitor: a flood must not become a flood of the database. */
const refused = new Map<string, { limit: Exclude<Answer, "ok">; minute: number }>();
const MAX_REFUSED = 10_000;

/**
 * Counts what the visitor asks for. Throws QuotaReachedError at a limit, and any other error when it
 * couldn't be counted: in both cases nothing may be read.
 */
export async function takeRpcQuota(ip: string | null, { reads = 0, calls = 0 }: { reads?: number; calls?: number }): Promise<void> {
  const visitor = ip && visitorOf(ip);
  if (!visitor) throw new Error("the request has no client address");
  if (!process.env.SUPABASE_SERVICE_ROLE_KEY) throw new Error("Missing environment variable: SUPABASE_SERVICE_ROLE_KEY");
  const client = storedName(visitor);
  const minute = Math.floor(Date.now() / 60_000);
  // Only 'reads' stops everything: at the other limits the visitor still gets what is shared.
  const kind = `${client} ${calls > 0 ? "calls" : "reads"}`;
  const known = refused.get(kind);
  if (known?.minute === minute) throw new QuotaReachedError(known.limit);

  const { data, error } = await createAdminClient()
    .rpc("take_rpc_quota", {
      p_client: client, p_reads: reads, p_calls: calls,
      p_reads_per_minute: READS_PER_MINUTE, p_calls_per_minute: CALLS_PER_MINUTE, p_calls_per_day: CALLS_PER_DAY,
    })
    .abortSignal(AbortSignal.timeout(TIMEOUT_MS));
  if (error) throw new Error(`take_rpc_quota: ${error.message}`);
  const answer = ANSWERS.find((name) => name === data);
  if (!answer) throw new Error("take_rpc_quota: unexpected answer");
  if (answer === "ok") return;
  if (refused.size >= MAX_REFUSED) refused.clear();
  refused.set(kind, { limit: answer, minute });
  throw new QuotaReachedError(answer);
}
