// Calls the Sepolia RPC one request at a time, inside a time budget: waits and retries on a rate limit
// or a passing failure, and never starts a request that couldn't finish before the deadline.
import { BaseError, ResponseBodyTooLargeError } from "viem";
import type { Spend } from "./rpcBudget";
import { REQUEST_TIMEOUT_MS, singleAttemptClient } from "./serverRpc";

export type RpcClient = ReturnType<typeof singleAttemptClient>;
export type Clock = { now: () => number; sleep: (ms: number) => Promise<void> };

export const realClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/** Not a failure of the chain: what is left is for the next run. */
export class OutOfTimeError extends Error {
  constructor(cause?: unknown) {
    super("The time budget ended", { cause });
    this.name = "OutOfTimeError";
  }
}

/** The read used all the requests it may send. */
export class RequestLimitError extends Error {
  constructor(requests: number) {
    super(`The read stopped at its limit of ${requests} requests`);
    this.name = "RequestLimitError";
  }
}

const MAX_RATE_LIMIT_WAITS = 10;
const MAX_FAILURES = 5;
const MAX_WAIT_MS = 32_000;

/** Every error in the chain, from the one thrown to its root cause. */
function chain(error: unknown): Record<string, unknown>[] {
  const errors: Record<string, unknown>[] = [];
  for (let e = error; typeof e === "object" && e !== null && errors.length < 10; e = (e as { cause?: unknown }).cause) {
    errors.push(e as Record<string, unknown>);
  }
  return errors;
}

const has = (error: unknown, key: "status" | "code", ...values: number[]) => chain(error).some((e) => values.includes(e[key] as number));

// Providers have no common code for "too many blocks" or "too many results", only words. Alchemy on
// the Free plan: "you can make eth_getLogs requests with up to a 10 block range".
const RANGE_WORDS =
  /block range|range (?:is )?too (?:large|wide|big)|exceeds? (?:the )?(?:max(?:imum)? )?(?:block )?range|response size|query returned more than|too many (?:results|logs)/i;

export function isRateLimit(error: unknown): boolean {
  return has(error, "status", 429) || has(error, "code", 429);
}

/** The request asked for too many blocks, or its answer was too big: a smaller one can work. */
export function isRangeError(error: unknown): boolean {
  if (isRateLimit(error)) return false;
  if (chain(error).some((e) => e instanceof ResponseBodyTooLargeError) || has(error, "status", 413)) return true;
  return chain(error).some((e) => RANGE_WORDS.test(String(e.details ?? (e instanceof BaseError ? "" : e.message))));
}

function isPassing(error: unknown): boolean {
  // Nothing more today: see rpcBudget.ts.
  if (chain(error).some((e) => e.name === "QuotaReachedError")) return false;
  if (has(error, "status", 500, 502, 503, 504, 408) || has(error, "code", -32603, -32005)) return true;
  // No answer at all: a timeout or a dropped connection.
  return chain(error).some((e) => e.name === "TimeoutError" || (e.name === "HttpRequestError" && e.status === undefined));
}

function retryAfterMs(error: unknown): number | null {
  for (const e of chain(error)) {
    const seconds = Number.parseInt((e.headers as Headers | undefined)?.get?.("retry-after") ?? "", 10);
    if (seconds >= 0) return seconds * 1000;
  }
  return null;
}

export type RpcReader = {
  call: <T>(request: (client: RpcClient) => Promise<T>) => Promise<T>;
  /** Whether `ms` of work still fits before the deadline. */
  hasTimeFor: (ms: number) => boolean;
  sleep: (ms: number) => Promise<void>;
};

/**
 * `paceMs` is the minimum time between the start of two requests. The Alchemy Free plan allows 300
 * compute units per second, five eth_getLogs, shared with everything else that uses the key.
 * `maxRequests` counts every request sent, retries included, and `spend` pays for each one.
 */
export function createRpcReader({ spend, budgetMs, paceMs, maxRequests = Infinity, clock = realClock }: { spend: Spend; budgetMs: number; paceMs: number; maxRequests?: number; clock?: Clock }): RpcReader {
  const client = singleAttemptClient(spend);
  const deadline = clock.now() + budgetMs;
  let nextStart = 0;
  let requests = 0;

  const hasTimeFor = (ms: number) => clock.now() + ms <= deadline;

  async function call<T>(request: (client: RpcClient) => Promise<T>): Promise<T> {
    let rateLimits = 0;
    let failures = 0;
    for (;;) {
      const pause = nextStart - clock.now();
      if (pause > 0) await clock.sleep(pause);
      if (!hasTimeFor(REQUEST_TIMEOUT_MS)) throw new OutOfTimeError();
      if (requests >= maxRequests) throw new RequestLimitError(maxRequests);
      requests += 1;
      nextStart = clock.now() + paceMs;
      try {
        return await request(client);
      } catch (error) {
        let retry: number;
        if (isRateLimit(error)) retry = ++rateLimits > MAX_RATE_LIMIT_WAITS ? -1 : rateLimits;
        else if (!isRangeError(error) && isPassing(error)) retry = ++failures > MAX_FAILURES ? -1 : failures;
        else throw error;
        if (retry < 0) throw error;

        const wait = retryAfterMs(error) ?? Math.min(MAX_WAIT_MS, 1000 * 2 ** (retry - 1)) + Math.random() * 1000;
        if (!hasTimeFor(wait + REQUEST_TIMEOUT_MS)) throw new OutOfTimeError(error);
        await clock.sleep(wait);
      }
    }
  }

  return { call, hasTimeFor, sleep: clock.sleep };
}
