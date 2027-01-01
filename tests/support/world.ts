import type { TestContext } from "node:test";
import { readOnChainActivity } from "@/lib/web3/events";
import { syncOnChainEvents, type SyncOptions } from "@/lib/web3/eventsSync";
import { address, mockChain, type MockLog } from "./chain";
import { databaseClient, type Database } from "./database";
import { reset, state } from "./state";

export const TOKEN = address(0xd1);
export const SECRET = "test-cron-secret";

type Hook = Parameters<typeof databaseClient>[1];
type ChainState = Parameters<typeof mockChain>[1];

/** An empty database (real Postgres, real migrations) and a local Sepolia, with the server pointing at both. */
export async function world(t: TestContext, db: Database, chainState: ChainState, { configured, hook }: { configured: string[]; hook?: Hook }) {
  reset();
  await db.exec("truncate onchain_events, onchain_cursors, rpc_budget, offerings, issuers cascade");
  const printed: string[] = [];
  for (const method of ["log", "info", "warn", "error"] as const) {
    t.mock.method(console, method, (...args: unknown[]) => printed.push(args.map((arg) => (arg instanceof Error ? `${arg.stack}` : typeof arg === "string" ? arg : JSON.stringify(arg))).join(" ")));
  }
  const chain = await mockChain(t, chainState);
  const configure = (offerings: string[]) => (process.env.NEXT_PUBLIC_OFERTAS_ONCHAIN = offerings.map((offering) => `${TOKEN}:${offering}`).join(";"));
  configure(configured);
  process.env.SEPOLIA_RPC_URL = chain.url;
  process.env.CRON_SECRET = SECRET;
  state.admin = databaseClient(db, hook);

  // Time passes only when the sync waits, or when a test says so.
  const time = { now: 0 };
  const clock = { now: () => time.now, sleep: async (ms: number) => void (time.now += ms) };
  const sync = (options: Partial<SyncOptions> = {}) =>
    syncOnChainEvents({ admin: state.admin as SyncOptions["admin"], budgetMs: 3_600_000, whenAnotherRunIsFaster: "stop", clock, ...options });
  return { chain, configure, printed, time, sync };
}

export const names = (logs: MockLog[]) => [...logs].sort((a, b) => a.block - b.block || a.index - b.index).map((log) => `${log.offering} ${log.block} ${log.index}`);

/** Opens /socios after the shared cache expired. */
export async function visit() {
  state.cache.clear();
  const { events, status } = await readOnChainActivity();
  return { events, status, shown: events.map((e) => [Number(e.blockNumber), e.final] as const).sort((a, b) => a[0] - b[0]) };
}
