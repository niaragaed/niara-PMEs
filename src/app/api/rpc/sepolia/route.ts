import "server-only";
import { z } from "zod";
import { MAX_RPC_BATCH } from "@/lib/web3/rpcProxyPath";
import { takeRpcQuota } from "@/lib/web3/rpcQuota";
import { redactRpc, safeErrorText, serverRpcUrl } from "@/lib/web3/serverRpc";

// The browser's Sepolia reads (src/lib/web3/config.ts points wagmi here). The RPC key stays on the
// server. Only what the site's pages call gets through; everything the visitor signs goes from the
// wallet to the wallet's own RPC and never passes here.
export const maxDuration = 30;

/** The largest request the site makes has about 10 KB (a multicall with every read of an offering). */
const MAX_BODY_BYTES = 64 * 1024;
/** Below the 10 s after which viem gives up in the browser, so it gets an answer it can retry. */
const UPSTREAM_TIMEOUT_MS = 8_000;

const address = z.string().regex(/^0x[0-9a-f]{40}$/i);
const hash = z.string().regex(/^0x[0-9a-f]{64}$/i);
const bytes = z.string().regex(/^0x([0-9a-f]{2})*$/i);
const block = z.union([z.literal("latest"), z.string().regex(/^0x[0-9a-f]{1,16}$/i)]);
const none = z.union([z.undefined(), z.tuple([])]);

// Every read of the site's client code, and the parameters it sends:
//   eth_call               readContract, useReadContract(s), simulateContract, and useBalance, which wagmi
//                          reads through the same multicall contract
//   eth_gasPrice           useGasPrice
//   eth_blockNumber, eth_getTransactionReceipt, eth_getTransactionByHash, eth_getBlockByNumber
//                          waitForTransactionReceipt; the block is only read to look for a transaction
//                          that replaced the one it waits for
// eth_getLogs isn't here: only the server reads events. eth_call takes no state or block overrides.
const METHODS: Record<string, z.ZodType> = {
  eth_call: z.tuple([z.strictObject({ to: address, data: bytes, from: address.optional() }), block]),
  eth_gasPrice: none,
  eth_blockNumber: none,
  eth_getTransactionReceipt: z.tuple([hash]),
  eth_getTransactionByHash: z.tuple([hash]),
  eth_getBlockByNumber: z.tuple([block, z.boolean()]),
};

const callSchema = z.strictObject({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.int().nonnegative(), z.string().max(64)]),
  method: z.string(),
  params: z.unknown().optional(),
});
type Call = z.infer<typeof callSchema>;

const answerSchema = z.object({
  id: z.union([z.number(), z.string()]),
  result: z.unknown().optional(),
  error: z.object({ code: z.number(), message: z.string(), data: z.unknown().optional() }).optional(),
});

const refuse = (status: number, error: string, headers: Record<string, string> = {}) =>
  Response.json({ error }, { status, headers: { "cache-control": "no-store", ...headers } });

/** Browsers send Origin on every POST, and a page can't change it. */
function fromThisSite(request: Request): boolean {
  const origin = request.headers.get("origin");
  return origin !== null && URL.canParse(origin) && new URL(origin).host === request.headers.get("host");
}

/** The body as text, or null as soon as it passes the limit, whatever Content-Length says. */
async function readBody(request: Request): Promise<string | null> {
  const reader = request.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (let part = await reader?.read(); part?.value; part = await reader?.read()) {
    size += part.value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader?.cancel();
      return null;
    }
    chunks.push(part.value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** The calls, or null if any of them isn't one the site makes. */
function parseCalls(body: string): { calls: Call[]; batched: boolean } | null {
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    return null;
  }
  const batched = Array.isArray(json);
  const parsed = z.array(callSchema).min(1).max(MAX_RPC_BATCH).safeParse(batched ? json : [json]);
  if (!parsed.success) return null;
  const calls = parsed.data;
  if (new Set(calls.map(({ id }) => String(id))).size !== calls.length) return null;
  const allowed = calls.every(({ method, params }) => Object.hasOwn(METHODS, method) && METHODS[method].safeParse(params).success);
  return allowed ? { calls, batched } : null;
}

/** Sends the calls and returns one clean answer per call: nothing else of the reply goes to the browser. */
async function forward(calls: Call[]) {
  const response = await fetch(serverRpcUrl(), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(calls.map(({ id, method, params }) => ({ jsonrpc: "2.0", id, method, params: params ?? [] }))),
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
  });
  const parsed = z.array(answerSchema).safeParse(await response.json().catch(() => null));
  const answers = new Map(parsed.data?.map((answer) => [String(answer.id), answer]));
  return calls.map(({ id }) => {
    const answer = answers.get(String(id));
    if (!answer || (answer.result === undefined && !answer.error)) throw new Error(`the RPC answered HTTP ${response.status} without a result for every call`);
    if (!answer.error) return { jsonrpc: "2.0", id, result: answer.result };
    // `data` is what a revert returned: the page needs it to name the contract's error.
    const { code, message, data } = answer.error;
    return { jsonrpc: "2.0", id, error: { code, message: redactRpc(message), ...(bytes.safeParse(data).success && { data }) } };
  });
}

export async function POST(request: Request) {
  if (!fromThisSite(request)) return refuse(403, "origin not allowed");
  if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/json") return refuse(415, "send application/json");
  const body = await readBody(request);
  if (body === null) return refuse(413, "request too large");
  const parsed = parseCalls(body);
  if (!parsed) return refuse(400, "request not allowed");

  try {
    // On Vercel this header always holds the real address: the platform replaces what the client sent.
    const ip = request.headers.get("x-forwarded-for")?.split(",")[0].trim() ?? null;
    const quota = await takeRpcQuota(ip, parsed.calls.length);
    // viem waits for Retry-After and tries again. Without the header it gives up after a few seconds.
    if (quota === "minute") return refuse(429, "too many requests", { "retry-after": String(60 - new Date().getUTCSeconds()) });
    if (quota === "day") return refuse(429, "daily limit reached");
  } catch (error) {
    // Uncounted reads could spend the whole quota, so without the counter there are none.
    console.error(`[rpc/sepolia] refused, quota not checked: ${safeErrorText(error)}`);
    return refuse(503, "temporarily unavailable");
  }

  try {
    const answers = await forward(parsed.calls);
    return Response.json(parsed.batched ? answers : answers[0], { headers: { "cache-control": "no-store" } });
  } catch (error) {
    console.error(`[rpc/sepolia] ${safeErrorText(error)}`);
    return refuse(502, "the Sepolia RPC did not answer");
  }
}
