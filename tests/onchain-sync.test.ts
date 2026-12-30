import assert from "node:assert/strict";
import { before, test, type TestContext } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { GET } from "@/app/api/cron/sync-onchain/route";
import { OnChainSyncNotice } from "@/components/socios/OnChainSyncNotice";
import { en } from "@/lib/i18n/en";
import { describeOnChainError } from "@/lib/web3/errors";
import { readOnChainActivity } from "@/lib/web3/events";
import { syncOnChainEvents, type SyncOptions } from "@/lib/web3/eventsSync";
import { publicClient } from "@/lib/web3/serverRpc";
import { address, hash, mockChain, type MockLog } from "./support/chain";
import { databaseClient, migratedDatabase, type Database } from "./support/database";
import { reset, state } from "./support/state";

// The real sync against a real Postgres (PGlite, with the real migrations) and a local Sepolia RPC.

const [A, B, C, TOKEN] = [address(0xa1), address(0xb1), address(0xc1), address(0xd1)];
const SECRET = "test-cron-secret";

let db: Database;
before(async (t) => {
  db = await migratedDatabase(t as TestContext);
});

type Hook = Parameters<typeof databaseClient>[1];
type ChainState = Parameters<typeof mockChain>[1];

async function setup(t: TestContext, chainState: ChainState, { configured = [A], hook }: { configured?: string[]; hook?: Hook } = {}) {
  reset();
  await db.exec("truncate onchain_events, onchain_cursors, offerings, issuers cascade");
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

const cursors = async () =>
  Object.fromEntries((await db.query<{ a: string; n: number }>("select offering_address as a, last_synced_block as n from onchain_cursors")).rows.map(({ a, n }) => [a, Number(n)]));
const savedEvents = async () =>
  (await db.query<{ e: string }>("select offering_address || ' ' || block_number || ' ' || log_index as e from onchain_events order by block_number, log_index")).rows.map(({ e }) => e);
const names = (logs: MockLog[]) => [...logs].sort((a, b) => a.block - b.block || a.index - b.index).map((log) => `${log.offering} ${log.block} ${log.index}`);
const cron = async () => {
  const response = await GET(new Request("https://site.test/api/cron/sync-onchain", { headers: { authorization: `Bearer ${SECRET}` } }));
  return { status: response.status, body: await response.json() };
};
const gone = () => {
  throw new Error("connection lost");
};

/** An offering published by an issuer, as it is in the database after publication. */
async function selfService(offering: string, { rede = "sepolia", status = "confirmada" } = {}) {
  const evm = rede === "sepolia";
  await db.query(
    `with issuer as (insert into issuers (legal_name, tax_id, annual_revenue_cents) values ('Test', '1', 1) returning id)
     insert into offerings (issuer_id, target_min_cents, base_cap_cents, hard_cap_cents, opens_at, closes_at, rede, sync_status, contract_address, token_address,
                            onchain_emissor_wallet, expected_emissor_wallet, chain_id, tx_hash)
     select id, 1, 100, 100, now(), now() + interval '1 day', $1, $2, $3, $3, $3, $3, $4, $5 from issuer`,
    [rede, status, offering, evm ? 11155111 : null, evm ? hash(Number(BigInt(offering) % BigInt(1_000_000))) : "5".repeat(88)],
  );
}

test("735,594 blocks behind: every block is read once and the four events missing in production are saved", async (t) => {
  // The production numbers of 2026-12-28.
  const missing = [
    [11_787_734, "0xe4e7c347823f648abba73b31855e2fc1d7fe2fb1"],
    [11_802_772, "0xaef8c045caabe0f283bd92893031f4f2644d534f"],
    [11_803_464, "0x4378e93588603385b1a51b74c06c0a9fcfc66a16"],
    [11_864_857, "0xdd9a14c221c6d9e2cf33c56d8a4bf7c8bdfaf938"],
  ] as const;
  const logs = missing.map(([block, offering], i) => ({ offering, block, tx: hash(i + 1), index: 7 }));
  const offerings = missing.map(([, offering]) => offering);
  const deploy = 11_694_107;
  const { chain, sync } = await setup(t, { head: 12_429_764, finalized: 12_429_700, deployed: Object.fromEntries(offerings.map((offering) => [offering, deploy])), logs }, { configured: offerings });

  const report = await sync();
  assert.deepEqual(report, { ok: true, from: deploy, to: 12_429_700, finalized: 12_429_700, blocksBehind: 0, windows: 74, newEvents: 4, offerings: 4, problems: [] });
  for (const offering of offerings) assert.deepEqual(chain.coverage(offering), [deploy, 12_429_700]);
  assert.deepEqual(await savedEvents(), names(logs));
  assert.deepEqual(new Set(Object.values(await cursors())), new Set([12_429_700]));

  // Nothing new: nothing is read or saved again.
  const reads = chain.read.length;
  assert.deepEqual(await sync(), { ...report, from: null, to: null, windows: 0, newEvents: 0 });
  assert.equal(chain.read.length, reads);
});

for (const [moment, hook, savedWindows] of [
  ["before", (operation: string, when: string) => operation === "rpc save_onchain_window" && when === "before" && gone(), 0],
  ["after", (operation: string, when: string) => operation === "rpc save_onchain_window" && when === "after" && gone(), 1],
] as const) {
  test(`a connection lost ${moment} a save: not ok, and the next run loses nothing`, async (t) => {
    const logs = [{ offering: A, block: 5_000, tx: hash(1), index: 0 }, { offering: A, block: 15_000, tx: hash(2), index: 0 }];
    const { sync } = await setup(t, { head: 20_100, finalized: 20_000, deployed: { [A]: 1 }, logs }, { hook });
    const failed = await sync();
    assert.deepEqual([failed.ok, failed.windows, failed.problems], [false, 0, ["connection lost"]]);
    assert.deepEqual([await cursors(), await savedEvents()], [{ [A]: savedWindows * 10_000 }, names(logs).slice(0, savedWindows)]);

    state.admin = databaseClient(db);
    const next = await sync();
    assert.deepEqual([next.ok, next.from, next.to], [true, savedWindows * 10_000 + 1, 20_000]);
    assert.deepEqual(await savedEvents(), names(logs));
  });
}

test("a failure in the middle of a save keeps neither the events nor the cursor", async (t) => {
  const logs = [{ offering: A, block: 5_000, tx: hash(1), index: 0 }];
  const { sync } = await setup(t, { head: 9_100, finalized: 9_000, deployed: { [A]: 1 }, logs });
  // The events are already inserted when the cursor update fails.
  await db.exec(`create function break_cursor() returns trigger language plpgsql as $$ begin raise exception 'disk full'; end $$;
                 create trigger break_cursor before update on onchain_cursors for each row execute function break_cursor();`);
  try {
    const failed = await sync();
    assert.deepEqual([failed.ok, failed.newEvents, failed.blocksBehind], [false, 0, 9_000]);
    assert.match(failed.problems[0], /disk full/);
    assert.deepEqual([await cursors(), await savedEvents()], [{ [A]: 0 }, []]);
  } finally {
    await db.exec("drop trigger break_cursor on onchain_cursors; drop function break_cursor();");
  }
  assert.equal((await sync()).ok, true);
  assert.deepEqual(await savedEvents(), names(logs));
});

test("two runs at once lose, repeat and move back nothing", async (t) => {
  const logs = Array.from({ length: 60 }, (_, i) => ({ offering: i % 2 ? A : B, block: 1 + i * 3_000, tx: hash(i + 1), index: 0 }));
  const world = { head: 180_100, finalized: 180_000, deployed: { [A]: 1, [B]: 1 }, logs };
  for (const whenAnotherRunIsFaster of ["stop", "continue"] as const) {
    let highest = 0;
    let movedBack = false;
    const hook = async (operation: string, moment: string) => {
      if (operation !== "rpc save_onchain_window" || moment !== "after") return;
      const lowest = Math.min(...Object.values(await cursors()));
      movedBack ||= lowest < highest;
      highest = Math.max(highest, lowest);
    };
    const { sync } = await setup(t, world, { configured: [A, B], hook });
    const reports = await Promise.all([sync({ whenAnotherRunIsFaster }), sync({ whenAnotherRunIsFaster })]);
    assert.ok(reports.some((report) => report.ok), JSON.stringify(reports));
    for (const report of reports.filter((r) => !r.ok)) assert.deepEqual(report.problems, ["Another run is saving the same blocks"]);
    if (whenAnotherRunIsFaster === "continue") assert.ok(reports.every((report) => report.ok));
    assert.equal(movedBack, false);
    assert.equal(reports.reduce((total, report) => total + report.newEvents, 0), logs.length);
    assert.deepEqual([await cursors(), await savedEvents()], [{ [A]: 180_000, [B]: 180_000 }, names(logs)]);
  }
});

test("an offering added later gets its events since its own deploy block", async (t) => {
  const logs = [{ offering: A, block: 100, tx: hash(1), index: 0 }, { offering: B, block: 5_000, tx: hash(2), index: 0 }, { offering: C, block: 45_000, tx: hash(3), index: 0 }];
  const { chain, configure, sync } = await setup(t, { head: 30_100, finalized: 30_000, deployed: { [A]: 1, [B]: 4_000, [C]: 40_000 }, logs });
  await sync();
  assert.deepEqual(await savedEvents(), names(logs.slice(0, 1)));

  configure([A, B]);
  chain.finalized = 50_000;
  chain.head = 50_100;
  await selfService(C);
  const report = await sync();
  assert.deepEqual([report.ok, report.from, report.to, report.offerings], [true, 4_000, 50_000, 3]);
  assert.deepEqual(await savedEvents(), names(logs));
  assert.deepEqual([chain.coverage(A), chain.coverage(B), chain.coverage(C)], [[1, 50_000], [4_000, 50_000], [40_000, 50_000]]);
});

test("the offerings are the configured ones plus every Sepolia one confirmed in the database", async (t) => {
  const { sync } = await setup(t, { head: 200, finalized: 100, deployed: { [A]: 1, [B]: 2, [C]: 3 } });
  await selfService(A); // also configured
  await selfService(B.toUpperCase().replace("0X", "0x"));
  await selfService(C, { status: "divergente" }); // confirmed, then edited in the database
  await selfService("FKefGFhUmgXBM1xCtSFBWpoNnp3wuPJs6Yddpsp67J2y", { rede: "solana-devnet" });
  const report = await sync();
  assert.deepEqual([report.ok, report.offerings, await cursors()], [true, 3, { [A]: 100, [B]: 100, [C]: 100 }]);
});

test("a list of offerings that can't be read completely is never ok", async (t) => {
  const { sync } = await setup(t, { head: 200, finalized: 100, deployed: { [A]: 1 } }, { hook: (operation) => operation === "select offerings" && gone() });
  assert.deepEqual([(await sync()).ok, await cursors()], [false, {}]);

  state.admin = databaseClient(db);
  process.env.NEXT_PUBLIC_OFERTAS_ONCHAIN = `${TOKEN}:${A};${TOKEN}:0x123`;
  assert.match((await sync()).problems[0], /NEXT_PUBLIC_OFERTAS_ONCHAIN has an invalid pair/);
  process.env.NEXT_PUBLIC_OFERTAS_ONCHAIN = "";
  assert.match((await sync()).problems[0], /No Sepolia offering found/);
});

test("an address without a contract is reported and doesn't hold back the others; a new contract waits", async (t) => {
  const { chain, sync } = await setup(t, { head: 200, finalized: 100, deployed: { [A]: 1, [B]: 150 } }, { configured: [A, B, C] });
  const report = await sync();
  assert.deepEqual([report.ok, report.problems, report.blocksBehind], [false, [`No contract at offering address ${C}`], null]);
  assert.deepEqual(await cursors(), { [A]: 100 });
  chain.deployed[C] = 160;
  assert.equal((await sync()).ok, true); // B and C aren't final yet
  chain.finalized = 170;
  await sync();
  assert.deepEqual([await cursors(), chain.coverage(B)], [{ [A]: 170, [B]: 170, [C]: 170 }, [150, 170]]);
});

test("two equal events of one transaction are both saved", async (t) => {
  const logs = [0, 1].map((index) => ({ offering: A, block: 50, tx: hash(1), index }));
  const { sync } = await setup(t, { head: 200, finalized: 100, deployed: { [A]: 1 }, logs });
  assert.equal((await sync()).newEvents, 2);
  assert.deepEqual(await savedEvents(), names(logs));
});

test("every field of every event type is saved and read back", async (t) => {
  const types = ["Aporte", "OfertaEncerrada", "OfertaCancelada", "CotasResgatadas", "RecursosLiberados", "Reembolso"];
  const { sync } = await setup(t, { head: 100, finalized: 100, deployed: { [A]: 1 }, logs: types.map((event, i) => ({ offering: A, block: 10 + i, tx: hash(i + 1), index: i, event })) });
  assert.equal((await sync()).ok, true);
  const amount = BigInt("100000000000000000000");
  const { events } = await readOnChainActivity();
  const wallet = (investor: unknown) => (typeof investor === "string" ? investor.toLowerCase() : investor);
  assert.deepEqual(events.map((e) => [e.type, wallet(e.investor), e.amountWei, e.shares, e.feeWei]), [
    ["Aporte", address(0xbeef), amount, null, null],
    ["OfertaEncerrada", null, null, null, null],
    ["OfertaCancelada", null, null, null, null],
    ["CotasResgatadas", address(0xbeef), null, amount, null],
    ["RecursosLiberados", null, amount, null, amount],
    ["Reembolso", address(0xbeef), amount, null, null],
  ]);
  assert.deepEqual(events.map((e) => [e.blockNumber, e.timestamp, e.final]), types.map((_, i) => [BigInt(10 + i), 1_700_000_010 + i, true]));
});

test("a reorg after the finalized block leaves no false event", async (t) => {
  const kept = { offering: A, block: 90, tx: hash(1), index: 0 };
  const dropped = { offering: A, block: 150, tx: hash(2), index: 0 };
  const { chain, sync } = await setup(t, { head: 200, finalized: 100, deployed: { [A]: 1 }, logs: [kept, dropped] });
  await sync();
  assert.deepEqual([await savedEvents(), await cursors()], [names([kept]), { [A]: 100 }]);
  const shown = async () => (await readOnChainActivity()).events.map((e) => [Number(e.blockNumber), e.final]);
  assert.deepEqual(await shown(), [[90, true], [150, false]]);

  // The network drops that block; the transaction lands in another one.
  const moved = { ...dropped, block: 155 };
  chain.logs = [kept, moved];
  chain.reorged.add(150);
  assert.deepEqual(await shown(), [[90, true], [155, false]]);
  chain.finalized = 160;
  await sync();
  assert.deepEqual([await savedEvents(), await shown()], [names([kept, moved]), [[90, true], [155, true]]]);

  // An RPC node that lags behind never moves a cursor back.
  chain.finalized = 120;
  assert.equal((await sync()).ok, true);
  assert.deepEqual(await cursors(), { [A]: 160 });
});

test("a log from another version of a block, or outside the request, saves nothing", async (t) => {
  const { chain, sync } = await setup(t, { head: 200, finalized: 100, deployed: { [A]: 1 }, logs: [{ offering: A, block: 50, tx: hash(1), index: 0 }] });
  chain.refuse = ({ method }) => void (method === "eth_getBlockByNumber" && chain.read.length > 0 && chain.reorged.add(50));
  const report = await sync();
  assert.deepEqual([report.ok, report.problems], [false, ["The RPC returned two versions of block 50"]]);
  assert.deepEqual([await cursors(), await savedEvents()], [{ [A]: 0 }, []]);
});

test("a 10-block limit (Alchemy Free): halves down to 10, covers everything once, wastes few requests", async (t) => {
  const logs = [{ offering: A, block: 1, tx: hash(1), index: 0 }, { offering: A, block: 3_000, tx: hash(2), index: 0 }];
  const { chain, sync } = await setup(t, { head: 3_100, finalized: 3_000, deployed: { [A]: 1 }, logs });
  chain.maxRange = 10;
  const report = await sync();
  assert.deepEqual([report.ok, report.windows, chain.coverage(A), await savedEvents()], [true, 300, [1, 3_000], names(logs)]);
  const refused = chain.calls.filter(({ method }) => method === "eth_getLogs").length - chain.read.length;
  assert.ok(refused <= 15, `${refused} refused requests for 300 windows`);
});

test("the window halves on a range or size error only, then grows back to 10,000", async (t) => {
  const { chain, sync } = await setup(t, { head: 400_100, finalized: 400_000, deployed: { [A]: 1 } });
  const spans = () => chain.read.map(({ from, to }) => to - from + 1);
  const sizeErrors = [
    { status: 200, code: -32602, message: "Log response size exceeded. This block range should work: [0x1, 0x2]" },
    { status: 200, code: -32005, message: "query returned more than 10000 results" },
    { status: 413, message: "Request Entity Too Large" },
  ];
  chain.refuse = ({ method }) => (method === "eth_getLogs" ? sizeErrors.shift() : undefined);
  assert.equal((await sync()).ok, true);
  assert.deepEqual([spans()[0], spans().at(-2), chain.coverage(A)], [1_250, 10_000, [1, 400_000]]);

  // Another error doesn't touch the size, and one that will never pass ends the run.
  const errors = [{ status: 503 }, { status: 401, message: "Must be authenticated!" }];
  chain.finalized = 420_000;
  chain.head = 420_100;
  chain.refuse = ({ method }) => (method === "eth_getLogs" ? errors.shift() : undefined);
  const refused = await sync();
  assert.deepEqual([refused.ok, refused.blocksBehind, await cursors()], [false, 20_000, { [A]: 400_000 }]);
  await sync();
  assert.deepEqual([spans().at(-1), chain.coverage(A)], [10_000, [1, 420_000]]);
});

test("a range error that persists at 10 blocks ends the run", async (t) => {
  const { chain, sync } = await setup(t, { head: 3_100, finalized: 3_000, deployed: { [A]: 1 } });
  chain.maxRange = 5;
  const report = await sync();
  assert.deepEqual([report.ok, report.windows], [false, 0]);
  assert.match(report.problems[0], /10 block range/);
  assert.equal(chain.calls.filter(({ method }) => method === "eth_getLogs").length, 10); // 3,000 halved down to 10
});

test("429: waits as told, or longer each time, and goes on", async (t) => {
  const { chain, sync, time } = await setup(t, { head: 5_100, finalized: 5_000, deployed: { [A]: 1 } });
  const refusals = [{ status: 429, headers: { "retry-after": "7" } }, { status: 429 }, { status: 429 }];
  const waits: number[] = [];
  let last = 0;
  chain.refuse = ({ method }) => {
    if (method !== "eth_getLogs") return undefined;
    waits.push(time.now - last);
    last = time.now;
    return refusals.shift();
  };
  assert.equal((await sync()).ok, true);
  assert.equal(waits[1], 7_000);
  assert.ok(waits[2] >= 2_000 && waits[2] < 3_000 && waits[3] >= 4_000 && waits[3] < 5_000, String(waits));
  assert.deepEqual(chain.coverage(A), [1, 5_000]);
});

test("429 that never ends: stops inside the budget and says so", async (t) => {
  const { chain, sync, time } = await setup(t, { head: 5_100, finalized: 5_000, deployed: { [A]: 1 } });
  chain.refuse = ({ method }) => (method === "eth_getLogs" ? { status: 429, message: "Your app has exceeded its compute units per second capacity" } : undefined);
  const report = await sync({ budgetMs: 100_000 });
  assert.deepEqual([report.ok, report.blocksBehind, await cursors()], [false, 5_000, { [A]: 0 }]);
  assert.match(report.problems[0], /^The time budget ended.*compute units per second/);
  assert.ok(time.now <= 100_000 - 15_000, `still trying at ${time.now} ms`);
});

test("the time budget: no window starts without time to finish, and the next runs continue", async (t) => {
  const { chain, sync, time } = await setup(t, { head: 200_100, finalized: 200_000, deployed: { [A]: 1 } });
  chain.refuse = ({ method }) => void (method === "eth_getLogs" && (time.now += 12_000)); // each read takes 12 s
  const reports = [];
  do {
    const start = time.now;
    reports.push(await sync({ budgetMs: 100_000 }));
    assert.ok(time.now - start <= 100_000, "ran past its budget");
  } while (!reports.at(-1)!.ok && reports.length < 20);
  const [first] = reports;
  assert.deepEqual([first.ok, first.from, first.to, first.windows, first.blocksBehind], [false, 1, 50_000, 5, 150_000]);
  assert.match(first.problems[0], /^The time budget ended; the next run continues from here/);
  assert.deepEqual([reports.map((report) => report.windows), chain.coverage(A)], [[5, 5, 5, 5], [1, 200_000]]);
});

test("more than 1,000 events and offerings: none is cut off by the API row limit", async (t) => {
  const { chain } = await setup(t, { head: 5_000, finalized: 5_000, deployed: { [A]: 1 } });
  await db.exec(`insert into onchain_cursors (offering_address, deploy_block, last_synced_block)
                 select '0x' || lpad(to_hex(g), 40, '0'), 1, 5000 from generate_series(1, 2300) g;
                 insert into onchain_events (tx_hash, log_index, block_number, block_hash, block_timestamp, offering_address, event_name, amount_wei)
                 select '0x' || lpad(to_hex(g), 64, '0'), 0, g, '0x' || lpad(to_hex(g), 64, '0'), g, '${A}', 'Aporte', '1' from generate_series(1, 2500) g;`);
  const { events, status } = await readOnChainActivity();
  assert.deepEqual([events.length, new Set(events.map((e) => e.txHash)).size], [2_500, 2_500]);
  assert.equal(status.lastSyncedBlock, 5_000);
  assert.equal(chain.read.length, 0);
});

test("/socios reads only the newest blocks, never syncs, and says what is missing", async (t) => {
  const logs = [{ offering: A, block: 500, tx: hash(1), index: 0 }, { offering: A, block: 1_500, tx: hash(2), index: 0 }, { offering: A, block: 5_050, tx: hash(3), index: 0 }];
  const { chain, sync, configure } = await setup(t, { head: 1_100, finalized: 1_000, deployed: { [A]: 1, [B]: 1 }, logs });
  await sync();
  chain.finalized = 5_000;
  chain.head = 5_100;
  chain.read.length = 0;
  configure([A, B]);
  const before = await cursors();
  const { events, status } = await readOnChainActivity();
  // Block 1,500 is final but not saved: it is counted as missing, not shown as if it didn't exist.
  assert.deepEqual(events.map((e) => [Number(e.blockNumber), e.final]), [[500, true], [5_050, false]]);
  assert.deepEqual({ ...status, lastSyncedAt: typeof status.lastSyncedAt }, { lastSyncedBlock: 1_000, lastSyncedAt: "string", blocksBehind: 4_000, offeringsNotStarted: 1, latestRead: true });
  assert.deepEqual([chain.coverage(A), await cursors()], [[5_001, 5_100], before]);

  const html = async (value: typeof status | null) => renderToStaticMarkup(await OnChainSyncNotice({ status: value })).replaceAll("&#x27;", "'");
  const text = en.partners.sync;
  const behind = await html(status);
  assert.ok(behind.includes('role="alert"') && behind.includes(text.behind("4.000", "14")) && behind.includes(text.notStarted("1")) && behind.includes("1.000"), behind);
  assert.ok(!(await html({ ...status, blocksBehind: 0, offeringsNotStarted: 0 })).includes('role="alert"'));
  assert.ok((await html(null)).includes(text.unreadable));

  chain.refuse = () => ({ status: 401, message: "Must be authenticated!" });
  const offline = await readOnChainActivity();
  assert.deepEqual([offline.events.length, offline.status.blocksBehind, offline.status.latestRead], [1, null, false]);
  assert.ok((await html(offline.status)).includes(text.latestUnread));
});

test("the cron answers 200 only when everything is saved, and 5xx otherwise", async (t) => {
  const { chain } = await setup(t, { head: 200, finalized: 100, deployed: { [A]: 1 }, logs: [{ offering: A, block: 50, tx: hash(1), index: 0 }] });
  const done = { ok: true, from: 1, to: 100, finalized: 100, blocksBehind: 0, windows: 1, newEvents: 1, offerings: 1, problems: [] };
  assert.deepEqual(await cron(), { status: 200, body: done });

  chain.finalized = 150;
  state.admin = databaseClient(db, (operation) => operation.startsWith("rpc") && gone());
  assert.deepEqual(await cron(), { status: 503, body: { ...done, ok: false, from: null, to: null, finalized: 150, blocksBehind: 50, windows: 0, newEvents: 0, problems: ["connection lost"] } });
});

test("without SEPOLIA_RPC_URL the sync fails naming it, and doesn't use the public variable", async (t) => {
  const { chain } = await setup(t, { head: 200, finalized: 100, deployed: { [A]: 1 } });
  process.env.NEXT_PUBLIC_SEPOLIA_RPC_URL = chain.url;
  t.after(() => delete process.env.NEXT_PUBLIC_SEPOLIA_RPC_URL);
  for (const value of [undefined, "", "  "]) {
    if (value === undefined) delete process.env.SEPOLIA_RPC_URL;
    else process.env.SEPOLIA_RPC_URL = value;
    const { status, body } = await cron();
    assert.deepEqual([status, body.ok], [503, false]);
    assert.match(body.problems[0], /^Missing environment variable: SEPOLIA_RPC_URL/);
  }
  assert.equal(chain.calls.length, 0);
});

test("the RPC URL and its key never reach a log or an answer", async (t) => {
  const { chain, printed, sync } = await setup(t, { head: 200, finalized: 100, deployed: { [A]: 1 } });
  const url = new URL(chain.url);
  const seen: string[] = [];
  // Some providers repeat the address in the error itself.
  chain.refuse = () => ({ status: 401, message: `Must be authenticated! ${chain.url} key ${url.pathname.split("/")[2]}` });
  seen.push(JSON.stringify(await cron()), JSON.stringify((await readOnChainActivity()).status));
  const failure = await publicClient().getBlockNumber().catch((error: unknown) => error);
  assert.ok(String(failure).includes("SECRET-RPC-KEY"), "the test no longer has an error with the key in it");
  seen.push(describeOnChainError(failure, en.chainErrors.evm), describeOnChainError(new Error(chain.url), en.chainErrors.evm));
  // Nobody answers.
  process.env.SEPOLIA_RPC_URL = "http://127.0.0.1:1/v2/SECRET-RPC-KEY-0123456789";
  const offline = await sync();
  assert.equal(offline.ok, false);
  seen.push(JSON.stringify(offline));

  assert.ok(printed.length >= 4 && seen.every((text) => text.length > 0));
  for (const text of [...printed, ...seen]) {
    for (const secret of ["SECRET-RPC-KEY", url.host, "127.0.0.1:1"]) assert.ok(!text.includes(secret), text);
  }
});
