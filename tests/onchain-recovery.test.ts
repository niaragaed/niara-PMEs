import assert from "node:assert/strict";
import { before, test, type TestContext } from "node:test";
import { GET } from "@/app/api/cron/sync-onchain/route";
import { realClock } from "@/lib/web3/rpcReader";
import { address, hash } from "./support/chain";
import { databaseClient, migratedDatabase, type Database } from "./support/database";
import { state } from "./support/state";
import { names, SECRET, world } from "./support/world";

// The scheduled route, called the way Vercel calls it. Vercel doesn't retry a failed run, so the next
// hourly one must be enough by itself.

const A = address(0xa1);
const HOUR = 3_600_000;
const BLOCKS_PER_HOUR = 300;

let db: Database;
before(async (t) => {
  db = await migratedDatabase(t as TestContext);
});

async function setup(t: TestContext, ...[chainState, options]: [Parameters<typeof world>[2], Parameters<typeof world>[3]]) {
  const site = await world(t, db, chainState, options);
  // The route uses the real clock: time passes only when the sync waits or when a test says so.
  t.mock.method(realClock, "now", () => site.time.now);
  t.mock.method(realClock, "sleep", async (ms: number) => void (site.time.now += ms));
  return site;
}
const run = async () => {
  const response = await GET(new Request("https://site.test/api/cron/sync-onchain", { headers: { authorization: `Bearer ${SECRET}` } }));
  return { status: response.status, body: await response.json() };
};
const saved = async () =>
  (await db.query<{ e: string }>("select offering_address || ' ' || block_number || ' ' || log_index as e from onchain_events order by block_number, log_index")).rows.map(({ e }) => e);

type Site = Awaited<ReturnType<typeof setup>>;
const down = () => {
  throw new Error("connection lost");
};
const SAVE = "rpc save_onchain_window";
/** Fails only on the second window, so that something was saved before. */
const onSecondSave = (when: string, fail: () => unknown) => {
  let saves = 0;
  return (operation: string, moment: string) => (operation === SAVE && moment === when && ++saves === 2 ? fail() : undefined);
};

for (const [name, breakIt] of [
  ["the RPC answers nothing but 503", ({ chain }: Site) => void (chain.refuse = () => ({ status: 503 }))],
  ["the RPC refuses the key", ({ chain }: Site) => void (chain.refuse = () => ({ status: 401 }))],
  ["the RPC can't be reached", () => void (process.env.SEPOLIA_RPC_URL = "http://127.0.0.1:1")],
  ["SEPOLIA_RPC_URL is missing", () => void delete process.env.SEPOLIA_RPC_URL],
  ["a rate limit that never ends", ({ chain }: Site) => void (chain.refuse = ({ method }) => (method === "eth_getLogs" ? { status: 429 } : undefined))],
  ["the time budget ends", ({ chain, time }: Site) => void (chain.refuse = ({ method }) => void (method === "eth_getLogs" && (time.now += 200_000)))],
  ["the database is down", () => void (state.admin = databaseClient(db, down))],
  ["the database fails on the second save", () => void (state.admin = databaseClient(db, onSecondSave("before", down)))],
  ["the answer of the second save is lost", () => void (state.admin = databaseClient(db, onSecondSave("after", down)))],
] as [string, (site: Site) => void][]) {
  test(`${name}: 503, and the next hourly run is enough`, async (t) => {
    // Before the failure, in the failed run, and in the hour until the next one.
    const logs = [100, 5_000, 15_000, 25_000, 30_250].map((block, i) => ({ offering: A, block, tx: hash(i + 1), index: 0 }));
    const site = await setup(t, { head: 1_064, finalized: 1_000, deployed: { [A]: 1 }, logs }, { configured: [A] });
    assert.equal((await run()).status, 200);
    const healthy = { url: process.env.SEPOLIA_RPC_URL, refuse: site.chain.refuse, admin: state.admin };

    Object.assign(site.chain, { head: 30_064, finalized: 30_000 });
    site.time.now += HOUR;
    breakIt(site);
    const failed = await run();
    assert.equal(failed.status, 503);
    assert.ok(failed.body.ok === false && failed.body.problems.length > 0);
    assert.ok(!(await saved()).includes(names(logs)[4]));

    process.env.SEPOLIA_RPC_URL = healthy.url;
    site.chain.refuse = healthy.refuse;
    state.admin = healthy.admin;
    Object.assign(site.chain, { head: 30_064 + BLOCKS_PER_HOUR, finalized: 30_000 + BLOCKS_PER_HOUR });
    site.time.now += HOUR;
    const next = await run();
    assert.deepEqual([next.status, next.body.blocksBehind, next.body.problems], [200, 0, []]);
    assert.deepEqual(await saved(), names(logs));
  });
}

test("a run that is killed answers nothing, and the next hourly run is enough", async (t) => {
  const logs = [5_000, 15_000].map((block, i) => ({ offering: A, block, tx: hash(i + 1), index: 0 }));
  let killed = () => {};
  const stopped = new Promise<void>((resolve) => (killed = resolve));
  const hook = onSecondSave("before", () => (killed(), new Promise(() => {})));
  await setup(t, { head: 20_064, finalized: 20_000, deployed: { [A]: 1 }, logs }, { configured: [A], hook });
  void run();
  await stopped;
  assert.deepEqual(await saved(), names(logs).slice(0, 1));
  state.admin = databaseClient(db);
  assert.equal((await run()).status, 200);
  assert.deepEqual(await saved(), names(logs));
});

// The catch-up of the first run after the release: 735,594 blocks, 13 offerings without a cursor (each
// needs about 24 eth_getCode to find its deploy block), windows of 10,000 blocks as on Pay As You Go.
// The latencies are assumptions, in ms per request; nothing here was measured on the real RPC.
for (const [name, ms, runs] of [
  ["expected", { eth_getLogs: 600, eth_getCode: 200, eth_getBlockByNumber: 200, database: 100 }, 1],
  ["slow", { eth_getLogs: 2_000, eth_getCode: 500, eth_getBlockByNumber: 400, database: 300 }, 2],
  ["very slow", { eth_getLogs: 8_000, eth_getCode: 1_000, eth_getBlockByNumber: 1_000, database: 1_000 }, 5],
] as const) {
  test(`735,594 blocks behind, ${name} answers: ${runs} hourly run(s)`, async (t) => {
    const first = 11_694_107;
    const last = first + 735_594 - 1;
    // Ten created one after the other by the script, three published later.
    const offerings = Array.from({ length: 13 }, (_, i) => address(0xa00 + i));
    const deployed = Object.fromEntries(offerings.map((offering, i) => [offering, i < 10 ? first + i * 6 : first + (i - 9) * 90_000]));
    const logs = Array.from({ length: 40 }, (_, i) => ({ offering: offerings[i % 10], block: first + 100 + i * 18_000, tx: hash(i + 1), index: 0 }));
    const site = await setup(t, { head: last + 64, finalized: last, deployed, logs }, { configured: offerings });
    site.chain.maxRange = 10_000;
    site.chain.refuse = ({ method }) => void (site.time.now += ms[method as keyof typeof ms] ?? 200);
    state.admin = databaseClient(db, (_, moment) => void (moment === "before" && (site.time.now += ms.database)));

    const seconds: number[] = [];
    let answer;
    do {
      const start = site.time.now;
      answer = await run();
      seconds.push(Math.round((site.time.now - start) / 1000));
      assert.equal(answer.status, answer.body.blocksBehind === 0 ? 200 : 503);
    } while (answer.status !== 200 && seconds.length < 20);
    t.diagnostic(`${name}: ${seconds.join(" + ")} s, ${site.chain.calls.length} requests`);
    assert.equal(seconds.length, runs);
    assert.ok(seconds.every((s) => s <= 280), "past its budget");
    assert.deepEqual(await saved(), names(logs));
    for (const offering of offerings) assert.deepEqual(site.chain.coverage(offering), [deployed[offering], last]);
  });
}
