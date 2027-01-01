// The site's only Sepolia RPC: the event sync, /socios, the publication checks and, through
// /api/rpc/sepolia, the browser. Never give it a NEXT_PUBLIC_ name: Next.js copies those values into the
// browser code, and any visitor could then use the key and spend its quota. No "server-only" here, so
// the scripts and errors.ts can import it; in a browser the variable simply doesn't exist.
import { createPublicClient, http } from "viem";
import { sepolia } from "wagmi/chains";
import type { Spend } from "./rpcBudget";

export const REQUEST_TIMEOUT_MS = 15_000;

export class MissingRpcUrlError extends Error {
  constructor() {
    super("Missing environment variable: SEPOLIA_RPC_URL (the server's own Sepolia RPC, see .env.example).");
    this.name = "MissingRpcUrlError";
  }
}

/** Never falls back to a public RPC: that would hide the mistake. */
export function serverRpcUrl(): string {
  const url = process.env.SEPOLIA_RPC_URL?.trim();
  if (!url) throw new MissingRpcUrlError();
  return url;
}

/** Every request, retries included, is paid for before it is sent. */
const paidBy = (spend: Spend) => ({ onFetchRequest: (_: Request, { body }: RequestInit) => spend(String(body)) });

export function publicClient(spend: Spend) {
  return createPublicClient({ chain: sepolia, transport: http(serverRpcUrl(), { batch: true, ...paidBy(spend) }) });
}

/** One request per call and no retries of its own: src/lib/web3/rpcReader.ts decides when to retry. */
export function singleAttemptClient(spend: Spend) {
  return createPublicClient({ chain: sepolia, transport: http(serverRpcUrl(), { retryCount: 0, timeout: REQUEST_TIMEOUT_MS, ...paidBy(spend) }) });
}

/** The RPC URL, and every part of it that can be a key. scripts/check-client-bundle.ts looks for them. */
export function rpcKeys(): string[] {
  const value = process.env.SEPOLIA_RPC_URL?.trim();
  if (!value) return [];
  if (!URL.canParse(value)) return [value];
  const url = new URL(value);
  return [value, ...[...url.pathname.split("/"), ...url.searchParams.values(), url.username, url.password].filter((part) => part.length >= 8)];
}

/** Takes every URL out of a text, and then what is left of the RPC's: its host and its keys. */
export function redactRpc(text: string): string {
  const url = process.env.SEPOLIA_RPC_URL?.trim() ?? "";
  const hosts = URL.canParse(url) ? [new URL(url).host, new URL(url).hostname] : [];
  let redacted = text.replace(/\b(?:https?|wss?):\/\/[^\s"'<>)]+/gi, "[url]");
  for (const secret of [...rpcKeys(), ...hosts]) redacted = redacted.replaceAll(secret, "[rpc]");
  return redacted;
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
  return redactRpc(text);
}
