import "server-only";
import { z } from "zod";
import { shared } from "@/lib/shared-cache";
import { QuotaReachedError } from "./rpcBudget";
import { redactRpc, serverRpcUrl } from "./serverRpc";

// One Sepolia read for everybody who asks for the same thing. The browser route answers from here, so
// many people on one offering cost as much as one.

/** About one Sepolia block: an older answer could miss a block, a newer one would say the same. */
export const SHARED_SECONDS = 12;
/** The block number is how a page notices that its transaction was mined, so it can't wait for a block. */
const BLOCK_NUMBER_SECONDS = 3;

/** Below the 10 s after which viem gives up in the browser, so it gets an answer it can retry. */
const UPSTREAM_TIMEOUT_MS = 8_000;

const answerSchema = z.object({
  result: z.unknown().optional(),
  error: z.object({ code: z.number(), message: z.string(), data: z.unknown().optional() }).optional(),
});
const bytes = z.string().regex(/^0x([0-9a-f]{2})*$/i);

/** Runs before a call goes to the RPC, and stops it by throwing. */
export type Pay = (method: string) => Promise<void>;

export type RpcAnswer = { result: unknown } | { error: { code: number; message: string; data?: unknown } };

/** Carries an answer that nobody who asks later may get: an error, or a transaction that isn't mined yet. */
class NotSharedError extends Error {
  constructor(readonly answer: RpcAnswer) {
    super("This answer isn't kept");
  }
}

/** Sends one call. Only the result or the clean error comes back: nothing else the RPC said. */
async function send(method: string, params: unknown): Promise<RpcAnswer> {
  const response = await fetch(serverRpcUrl(), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
  });
  const { data } = answerSchema.safeParse(await response.json().catch(() => null));
  if (data?.error) {
    // `data` is what a revert returned: the page needs it to name the contract's error.
    const { code, message, data: revert } = data.error;
    return { error: { code, message: redactRpc(message), ...(bytes.safeParse(revert).success && { data: revert }) } };
  }
  if (data?.result === undefined) throw new Error(`the RPC answered HTTP ${response.status} without a result`);
  return { result: data.result };
}

const isMined = (method: string, result: unknown) =>
  method !== "eth_getTransactionByHash" || typeof (result as { blockNumber?: unknown } | null)?.blockNumber === "string";

/**
 * The answer to one read, which comes from the RPC at most once per `seconds` for all visitors.
 * Identical reads at the same moment wait for the same answer. `pay` runs only if this read really goes
 * to the RPC, right before it, and stops it by throwing.
 */
export async function sharedRead(method: string, params: unknown[], pay: Pay, seconds = method === "eth_blockNumber" ? BLOCK_NUMBER_SECONDS : SHARED_SECONDS): Promise<RpcAnswer> {
  for (;;) {
    let paidHere = false;
    try {
      return await shared("sepolia-read", [method, JSON.stringify(params)], seconds, async () => {
        paidHere = true;
        await pay(method);
        const answer = await send(method, params);
        if ("error" in answer || answer.result === null || !isMined(method, answer.result)) throw new NotSharedError(answer);
        return answer;
      });
    } catch (error) {
      if (error instanceof NotSharedError) return error.answer;
      // The visitor this one was waiting for had no quota left. That isn't this one's problem: ask again.
      if (error instanceof QuotaReachedError && !paidHere) continue;
      throw error;
    }
  }
}
