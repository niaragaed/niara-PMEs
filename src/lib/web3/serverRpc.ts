// The Sepolia RPC used by every read on the server (the event sync, /socios and the publication
// checks). It has its own variable because Next.js copies every NEXT_PUBLIC_ value into the browser
// code: a key in there can be used, and its quota spent, by any visitor. No "server-only" here, so
// scripts/backfill-onchain-cache.ts can use it too; in a browser the variable simply doesn't exist.
import { createPublicClient, http } from "viem";
import { sepolia } from "wagmi/chains";

export const REQUEST_TIMEOUT_MS = 15_000;

export class MissingRpcUrlError extends Error {
  constructor() {
    super("Missing environment variable: SEPOLIA_RPC_URL (the server's own Sepolia RPC, see .env.example).");
    this.name = "MissingRpcUrlError";
  }
}

/** Never falls back to the public variable or to a public RPC: both would hide the mistake. */
function serverRpcUrl(): string {
  const url = process.env.SEPOLIA_RPC_URL?.trim();
  if (!url) throw new MissingRpcUrlError();
  return url;
}

export function publicClient() {
  return createPublicClient({ chain: sepolia, transport: http(serverRpcUrl(), { batch: true }) });
}

/** One request per call and no retries of its own: src/lib/web3/rpcReader.ts decides when to retry. */
export function singleAttemptClient() {
  return createPublicClient({ chain: sepolia, transport: http(serverRpcUrl(), { retryCount: 0, timeout: REQUEST_TIMEOUT_MS }) });
}

/** The parts of the RPC URLs that must stay private: the host, and every long path segment or query value. */
function rpcSecrets(): string[] {
  return [process.env.SEPOLIA_RPC_URL, process.env.NEXT_PUBLIC_SEPOLIA_RPC_URL].flatMap((value) => {
    if (!value || !URL.canParse(value)) return [];
    const url = new URL(value);
    return [url.host, url.hostname, ...url.pathname.split("/"), ...url.searchParams.values(), url.username, url.password].filter((part) => part.length >= 8);
  });
}

/**
 * An error as text that can be logged or returned. viem puts the request URL, key included, in the
 * message of every failed request, so an error object must never reach a log or a response as is.
 */
export function safeErrorText(error: unknown): string {
  const { message, shortMessage, details, code, status } = (typeof error === "object" && error !== null ? error : {}) as Record<string, unknown>;
  // viem's full message also repeats the whole request body; the short one and the details say what happened.
  let text = typeof shortMessage === "string" ? shortMessage : typeof message === "string" ? message : String(error);
  if (typeof status === "number") text += ` HTTP ${status}.`;
  if (typeof details === "string" && !text.includes(details)) text += ` (${details})`;
  if (typeof code === "string") text += ` [${code}]`;
  text = text.replace(/\b(?:https?|wss?):\/\/[^\s"'<>)]+/gi, "[url]");
  for (const secret of rpcSecrets()) text = text.replaceAll(secret, "[rpc]");
  return text;
}
