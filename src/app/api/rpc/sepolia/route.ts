import "server-only";
import { z } from "zod";
import { encodeFunctionResult, multicall3Abi } from "viem";
import { readsIn, stateIfKnown } from "@/lib/web3/knownContracts";
import { MULTICALL3, type PublicState, type Read } from "@/lib/web3/publicState";
import { QuotaReachedError } from "@/lib/web3/rpcBudget";
import { MAX_RPC_BATCH, RPC_PROXY_PATH } from "@/lib/web3/rpcProxyPath";
import { takeRpcQuota } from "@/lib/web3/rpcQuota";
import { safeErrorText } from "@/lib/web3/serverRpc";
import { type Pay, publicRead, type RpcAnswer, SHARED_SECONDS, sharedRead } from "@/lib/web3/sharedReads";

// The browser's Sepolia reads (src/lib/web3/config.ts points wagmi here). The RPC key stays on the
// server. Only what the site's pages call gets through; everything the visitor signs goes from the
// wallet to the wallet's own RPC and never passes here.
export const maxDuration = 30;

/** The largest request the site makes has about 10 KB (a multicall with every read of an offering). */
const MAX_BODY_BYTES = 64 * 1024;

// After a visitor's transaction is mined, what the others share may still be from before it. So the
// answer that carries the receipt also sets this cookie with its block, and until everything shared is
// newer, this visitor's reads ask for the state at that block. It holds a public number and nothing else.
const OWN_BLOCK_COOKIE = "niara_own_block";
const OWN_BLOCK_SECONDS = SHARED_SECONDS + 3;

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
/** `reads`: what is inside an eth_call. The other methods name no contract. */
type Call = { id: number | string; method: string; params: unknown[]; reads: Read[] };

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

/** The calls, or null if any of them isn't one the site makes. The same read always gets the same text. */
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
  if (new Set(parsed.data.map(({ id }) => String(id))).size !== parsed.data.length) return null;
  const allowed: Call[] = [];
  for (const { id, method, params } of parsed.data) {
    const checked = Object.hasOwn(METHODS, method) ? METHODS[method].safeParse(params) : null;
    if (!checked?.success) return null;
    // Everything in the parameters is hexadecimal, a block name or a boolean: no meaning is in the case.
    const plain = JSON.parse(JSON.stringify(checked.data ?? []).toLowerCase());
    const reads = method === "eth_call" ? readsIn(plain[0]) : [];
    if (!reads) return null;
    allowed.push({ id, method, params: plain, reads });
  }
  return { calls: allowed, batched };
}

/** The block of the visitor's own last transaction, while what is shared can be older than it. */
function ownBlock(request: Request): number | null {
  const value = new RegExp(`(?:^|;\\s*)${OWN_BLOCK_COOKIE}=(\\d{1,12})(?:;|$)`).exec(request.headers.get("cookie") ?? "")?.[1];
  return value ? Number(value) : null;
}

const isRevert = (error: { code: number; message: string; data?: unknown }) => error.code === 3 || error.data !== undefined || /revert/i.test(error.message);

/** The answer to an eth_call that only asks for what is the same for everybody, or null if it asks for more. */
async function fromState({ params, reads }: Call, state: PublicState): Promise<RpcAnswer | null> {
  const results = await Promise.all(reads.map((read) => state.find(read)));
  const all = results.filter((result) => result !== undefined);
  if (all.length < results.length) return null;
  if ((params[0] as { to: string }).to === MULTICALL3) return { result: encodeFunctionResult({ abi: multicall3Abi, functionName: "aggregate3", result: all }) };
  const [{ success, returnData }] = all;
  return success ? { result: returnData } : { error: { code: 3, message: "execution reverted", data: returnData } };
}

async function read(call: Call, state: () => Promise<PublicState>, pay: Pay, own: number | null): Promise<RpcAnswer> {
  const { method, params, reads } = call;
  if (method === "eth_blockNumber") return publicRead("block_number", []);
  if (method === "eth_gasPrice") return publicRead("gas_price", []);
  // From here on the visitor chose something: a transaction, a block, an address or an amount. Only what
  // is the same for everybody is left out of the visitor's quota.
  if (method !== "eth_call" || params[1] !== "latest") return sharedRead(method, params, pay);
  // No function without arguments is longer than its four bytes, so this asks for nothing in vain.
  const current = reads.length > 0 && reads.every(({ data }) => data.length === 10) ? await state() : null;
  const forAll = current && (await fromState(call, current));
  if (current && forAll && (own === null || current.block >= own)) return forAll;
  if (own === null) return sharedRead(method, params, pay);
  return sharedRead(method, [params[0], `0x${own.toString(16)}`], pay).then(atOwnBlock, (error: unknown) => {
    // A few seconds old is better than nothing, and it is what everybody else sees.
    if (forAll && error instanceof QuotaReachedError) return forAll;
    throw error;
  });
}

function atOwnBlock(answer: RpcAnswer): RpcAnswer {
  // A node that hasn't got that block yet. viem tries again after a 502, and never after this error.
  if ("error" in answer && !isRevert(answer.error)) throw new Error(`no state at the visitor's own block: ${answer.error.message}`);
  return answer;
}

function respond(calls: Call[], answers: RpcAnswer[], batched: boolean, own: number | null): Response {
  const headers = new Headers({ "cache-control": "no-store" });
  const mined = calls.flatMap(({ method }, i) => {
    const answer = answers[i];
    const block = method === "eth_getTransactionReceipt" && "result" in answer ? Number((answer.result as { blockNumber?: string } | null)?.blockNumber) : NaN;
    return Number.isSafeInteger(block) ? block : [];
  });
  if (mined.length > 0) {
    headers.set("set-cookie", `${OWN_BLOCK_COOKIE}=${Math.max(own ?? 0, ...mined)}; Path=${RPC_PROXY_PATH}; Max-Age=${OWN_BLOCK_SECONDS}; HttpOnly; SameSite=Strict`);
  }
  const body = calls.map(({ id }, i) => ({ jsonrpc: "2.0", id, ...answers[i] }));
  return Response.json(batched ? body : body[0], { headers });
}

export async function POST(request: Request) {
  if (!fromThisSite(request)) return refuse(403, "origin not allowed");
  if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/json") return refuse(415, "send application/json");
  const body = await readBody(request);
  if (body === null) return refuse(413, "request too large");
  const parsed = parseCalls(body);
  if (!parsed) return refuse(400, "request not allowed");
  const { calls, batched } = parsed;

  // On Vercel this header always holds the real address: the platform replaces what the client sent.
  const ip = request.headers.get("x-forwarded-for")?.split(",")[0].trim() ?? null;
  // Uncounted reads could spend the whole quota, so without the counter there are none.
  let uncounted = false;
  const count = (amount: Parameters<typeof takeRpcQuota>[1]) =>
    takeRpcQuota(ip, amount).catch((error: unknown) => {
      uncounted ||= !(error instanceof QuotaReachedError);
      throw error;
    });

  try {
    await count({ reads: calls.length });
    const pay: Pay = (method) => count({ method });
    const state = await stateIfKnown(calls.flatMap(({ reads }) => reads));
    if (!state) return refuse(400, "contract not allowed");
    const own = ownBlock(request);
    // One failure refuses the batch, but what was already paid for is still finished and shared.
    const settled = await Promise.allSettled(calls.map((call) => read(call, state, pay, own)));
    const answers = settled.map((answer) => {
      if (answer.status === "fulfilled") return answer.value;
      const { reason } = answer;
      // Nothing more today. What is still shared in the same batch gets through.
      if (reason instanceof QuotaReachedError && reason.code !== undefined) return { error: { code: reason.code, message: reason.message } };
      throw reason;
    });
    return respond(calls, answers, batched, own);
  } catch (error) {
    if (error instanceof QuotaReachedError) {
      // viem waits for Retry-After and tries again. Without the header it gives up after a few seconds.
      return refuse(429, "too many requests", { "retry-after": String(60 - new Date().getUTCSeconds()) });
    }
    console.error(`[rpc/sepolia] ${uncounted ? "refused, quota not checked: " : ""}${safeErrorText(error)}`);
    return uncounted ? refuse(503, "temporarily unavailable") : refuse(502, "the read could not be answered");
  }
}
