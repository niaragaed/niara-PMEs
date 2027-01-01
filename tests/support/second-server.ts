import type { TestContext } from "node:test";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { databaseClient, type Database } from "./database";
import { state } from "./state";

// Another instance of the site, as Vercel starts them: its own memory and its own copy of every module.
// The only thing it shares with the others is the database, which stays in the main thread.

type Sent = { ip: string; body: unknown };
type Message = { id: number; request?: Sent; rpc?: [string, Record<string, unknown>]; answer?: unknown; printed?: string };

/** Starts one and returns a function that sends it a request for /api/rpc/sepolia, with what it `printed`. */
export async function secondServer(t: TestContext, db: Database) {
  const worker = new Worker(new URL(import.meta.url), { workerData: Object.fromEntries(Object.entries(process.env).filter(([name]) => /^(SEPOLIA_|NEXT_PUBLIC_)/.test(name))) });
  t.after(() => worker.terminate());
  const client = databaseClient(db);
  const waiting = new Map<number, (answer: unknown) => void>();
  const printed: string[] = [];
  const ready = new Promise<void>((resolve, reject) => {
    worker.on("error", reject);
    worker.on("message", async ({ id, rpc, answer, printed: line }: Message) => {
      if (line !== undefined) printed.push(line);
      else if (rpc) worker.postMessage({ id, answer: await client.rpc(...rpc) });
      else if (id === 0) resolve();
      else waiting.get(id)?.(answer);
    });
  });
  await ready;
  let next = 1;
  const send = (request: Sent) =>
    new Promise<{ status: number; body: string }>((resolve) => {
      const id = next++;
      waiting.set(id, (answer) => resolve(answer as { status: number; body: string }));
      worker.postMessage({ id, request });
    });
  return Object.assign(send, { printed });
}

async function serve() {
  Object.assign(process.env, workerData);
  console.error = (...args: unknown[]) => parentPort!.postMessage({ id: -1, printed: args.map(String).join(" ") });
  const { POST } = await import("@/app/api/rpc/sepolia/route");
  const waiting = new Map<number, (answer: unknown) => void>();
  let next = 1;
  const ask = (rpc: Message["rpc"]) =>
    new Promise((resolve) => {
      waiting.set(next, resolve);
      parentPort!.postMessage({ id: next++, rpc });
    });
  state.admin = { rpc: (name: string, args: Record<string, unknown>) => ({ abortSignal: () => ask([name, args]) }) };
  parentPort!.on("message", async ({ id, request, answer }: Message) => {
    if (!request) return waiting.get(id)?.(answer);
    const headers = { host: "site.test", origin: "https://site.test", "content-type": "application/json", "x-forwarded-for": request.ip };
    const response = await POST(new Request("https://site.test/api/rpc/sepolia", { method: "POST", headers, body: JSON.stringify(request.body) }));
    parentPort!.postMessage({ id, answer: { status: response.status, body: await response.text() } });
  });
  parentPort!.postMessage({ id: 0 });
}

if (!isMainThread) void serve();
