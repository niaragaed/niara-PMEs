import "server-only";
import { unstable_cache } from "next/cache";

// JSON has no bigint.
const encode = (value: unknown) => JSON.stringify(value, (_, item) => (typeof item === "bigint" ? { $bigint: item.toString() } : item));
const decode = (text: string) =>
  JSON.parse(text, (_, item) => (typeof item === "object" && item !== null && typeof item.$bigint === "string" ? BigInt(item.$bigint) : item));

const running = new Map<string, Promise<string>>();

/**
 * Runs `read` at most once per `seconds` for all visitors and returns the same result to all of them.
 * If it throws, nothing is kept and the next visitor runs it again.
 *
 * The store is Next.js's data cache, which every server instance of a region shares. When an entry
 * expires, that cache still returns it once while it reads again in the background: after a quiet hour
 * the first visitor would get an hour-old result. So the time is part of the key, and an entry is
 * never asked for after its own `seconds`. Visits that arrive together at the same instance wait for
 * the same read; two instances can still both miss at the same moment and read once each.
 */
export async function shared<T>(name: string, args: string[], seconds: number, read: () => Promise<T>): Promise<T> {
  const key = [name, ...args, String(Math.floor(Date.now() / (seconds * 1000)))];
  const id = JSON.stringify(key);
  let result = running.get(id);
  if (!result) {
    result = unstable_cache(async () => encode(await read()), key, { revalidate: seconds * 2 })().finally(() => running.delete(id));
    running.set(id, result);
  }
  return decode(await result) as T;
}
