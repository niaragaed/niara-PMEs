import assert from "node:assert/strict";
import { before, test, type TestContext } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { OnChainSyncNotice } from "@/components/socios/OnChainSyncNotice";
import { en } from "@/lib/i18n/en";
import { pt } from "@/lib/i18n/pt-br";
import { readContractFacts, readOnChainActivity, summarize, type SyncStatus } from "@/lib/web3/events";
import { address, hash, type MockLog } from "./support/chain";
import { databaseClient, migratedDatabase, type Database } from "./support/database";
import { state } from "./support/state";
import { visit, world } from "./support/world";

// What /socios shows of Sepolia: the database up to each offering's cursor, the chain from there on.

const [A, B, C, MBRL] = [address(0xa1), address(0xb1), address(0xc1), address(0xe1)];

let db: Database;
before(async (t) => {
  db = await migratedDatabase(t as TestContext);
});
const setup = (t: TestContext, chainState: Parameters<typeof world>[2], { configured = [A], hook }: Partial<Parameters<typeof world>[3]> = {}) => world(t, db, chainState, { configured, hook });
const investment = (block: number, over: Partial<MockLog> = {}): MockLog => ({ offering: A, block, tx: hash(block), index: 0, ...over });
const ISO_OF_BLOCK = (block: number) => new Date((1_700_000_000 + block) * 1000).toISOString();

test("an event between the cursor and the finalized block is shown, as final, without a warning", async (t) => {
  const logs = [investment(500), investment(1_200), investment(1_350)];
  const { chain, sync } = await setup(t, { head: 1_100, finalized: 1_000, deployed: { [A]: 1 }, logs });
  await sync();
  Object.assign(chain, { finalized: 1_300, head: 1_400 });
  chain.read.length = 0;
  const { shown, status } = await visit();
  assert.deepEqual(shown, [[500, true], [1_200, true], [1_350, false]]);
  assert.deepEqual([status.missing, status.offeringsNotRead, status.shownUpTo, status.lastSyncedBlock], [null, 0, 1_400, 1_000]);
  assert.deepEqual(chain.coverage(A), [1_001, 1_400]);
});

test("an event going from not final to final is on the page at every moment, once", async (t) => {
  const { chain, sync } = await setup(t, { head: 1_100, finalized: 1_000, deployed: { [A]: 1 }, logs: [investment(1_200)] });
  await sync();
  const seen: string[] = [];
  for (let head = 1_200; head <= 1_500; head += 25) {
    Object.assign(chain, { head, finalized: head - 100 });
    if (head === 1_400) await sync();
    const { shown, status } = await visit();
    assert.deepEqual([shown.length, status.missing], [1, null], `head ${head}`);
    seen.push(`${shown[0][1]}`);
  }
  assert.deepEqual([...new Set(seen)], ["false", "true"]);
  assert.equal(seen.lastIndexOf("false") < seen.indexOf("true"), true, "went back to not final");
});

test("a run that saves at any moment of the page read hides and repeats nothing", async (t) => {
  const logs = [investment(500), investment(1_100), investment(1_200, { index: 0 }), investment(1_200, { index: 1 }), investment(1_350)];
  for (const [operation, moment] of [
    ["select onchain_cursors", "before"], ["select onchain_cursors", "after"], ["select onchain_events", "before"], ["select onchain_events", "after"],
  ]) {
    for (const nth of [1, 2]) {
      let armed = false;
      let count = 0;
      const { chain, sync } = await setup(t, { head: 1_050, finalized: 1_000, deployed: { [A]: 1 }, logs });
      await sync();
      Object.assign(chain, { finalized: 1_300, head: 1_400 });
      // The other run has its own connection and its own RPC calls.
      const other = databaseClient(db);
      const run = async () => {
        if (!armed || ++count !== nth) return;
        armed = false;
        assert.equal((await sync({ admin: other as never })).ok, true);
      };
      state.admin = databaseClient(db, (op, when) => (op === operation && when === moment ? run() : undefined));
      armed = true;
      const { shown, status } = await visit();
      assert.deepEqual(shown, [[500, true], [1_100, true], [1_200, true], [1_200, true], [1_350, false]], `${operation} ${moment} ${nth}`);
      assert.equal(status.missing, null);
    }
  }
});

test("a run that saves between two pages of events repeats none", async (t) => {
  let armed = true;
  const { sync } = await setup(t, { head: 5_000, finalized: 5_000, deployed: { [A]: 1, [B]: 1 }, logs: [10, 20, 30].map((block) => investment(block, { offering: B, tx: hash(900_000 + block) })) }, {
    configured: [A, B],
    hook: async (operation, moment) => {
      if (operation !== "select onchain_events" || moment !== "after" || !armed) return;
      armed = false;
      assert.equal((await sync({ admin: databaseClient(db) as never })).ok, true); // older blocks: every later row moves
    },
  });
  await db.exec(`insert into onchain_cursors (offering_address, deploy_block, last_synced_block) values ('${A}', 1, 5000);
                 insert into onchain_events (tx_hash, log_index, block_number, block_hash, block_timestamp, offering_address, event_name, amount_wei)
                 select '0x' || lpad(to_hex(g), 64, '0'), 0, g, '0x' || lpad(to_hex(g), 64, '0'), g, '${A}', 'Aporte', '1' from generate_series(101, 2600) g;`);
  const { events } = await visit();
  assert.deepEqual([events.length, new Set(events.map((e) => `${e.txHash}-${e.logIndex}`)).size], [2_503, 2_503]);
});

test("a transaction that moved to another block is not shown twice", async (t) => {
  const { chain, sync } = await setup(t, { head: 1_100, finalized: 1_000, deployed: { [A]: 1 }, logs: [investment(1_050, { tx: hash(7), index: 3 })] });
  await sync();
  assert.deepEqual((await visit()).shown, [[1_050, false]]);
  // The cached page still holds block 1,050 when the final version is saved, at another position.
  chain.logs = [investment(1_052, { tx: hash(7), index: 5 })];
  Object.assign(chain, { head: 1_200, finalized: 1_100 });
  await sync();
  const { events } = await readOnChainActivity();
  assert.deepEqual(events.map((e) => [Number(e.blockNumber), e.final]), [[1_052, true]]);
});

test("offerings with different cursors, and one the sync hasn't started, are each read from their own block", async (t) => {
  const logs = [investment(1_200), investment(2_100), investment(2_050, { offering: B }), investment(1_900, { offering: C })];
  const { chain, sync, configure } = await setup(t, { head: 1_100, finalized: 1_000, deployed: { [A]: 1, [B]: 1, [C]: 1_800 }, logs });
  await sync();
  Object.assign(chain, { finalized: 2_000, head: 2_200 });
  configure([A, B, C]);
  await db.exec(`insert into onchain_cursors (offering_address, deploy_block, last_synced_block) values ('${B}', 1, 2000)`);
  chain.read.length = 0;
  const { shown, status } = await visit();
  assert.deepEqual(shown, [[1_200, true], [1_900, true], [2_050, false], [2_100, false]]);
  assert.deepEqual([status.missing, status.offeringsNotRead], [null, 0]);
  assert.deepEqual([chain.coverage(A), chain.coverage(B), chain.coverage(C)], [[1_001, 2_200], [2_001, 2_200], [1_800, 2_200]]);
});

test("the live read fails: the saved events stay, and the warning says which blocks and since when", async (t) => {
  const { chain, sync } = await setup(t, { head: 1_100, finalized: 1_000, deployed: { [A]: 1 }, logs: [investment(500), investment(1_200)] });
  await sync();
  Object.assign(chain, { finalized: 1_300, head: 1_400 });
  chain.refuse = () => ({ status: 401, message: "Must be authenticated!" });
  const offline = await visit();
  assert.deepEqual([offline.shown, offline.status.missing], [[[500, true]], { from: 1_001, to: null, since: null }]);

  // It fails half way: the newest blocks were read, the oldest ones weren't.
  let reads = 0;
  chain.maxRange = 100;
  chain.refuse = ({ method }) => (method === "eth_getLogs" && ++reads > 4 ? { status: 401, message: "Must be authenticated!" } : undefined);
  const half = await visit();
  assert.deepEqual([half.shown, half.status.missing], [[[500, true]], { from: 1_001, to: chain.read.at(-1)!.from - 1, since: ISO_OF_BLOCK(1_001) }]);
});

test("a gap over the bound: shows the newest 10,000 blocks and names the ones it left out", async (t) => {
  const logs = [investment(500), investment(5_000), investment(50_000)];
  const { chain, sync, configure } = await setup(t, { head: 1_100, finalized: 1_000, deployed: { [A]: 1, [B]: 1, [C]: 2 }, logs });
  await sync();
  Object.assign(chain, { finalized: 50_900, head: 51_000 });
  chain.read.length = 0;
  const { shown, status } = await visit();
  assert.deepEqual(shown, [[500, true], [50_000, true]]);
  assert.deepEqual([status.missing, chain.coverage(A)], [{ from: 1_001, to: 41_000, since: ISO_OF_BLOCK(1_001) }, [41_001, 51_000]]);

  // An offering at the head doesn't lose anything because another one is far behind, or was never read.
  configure([A, B, C]);
  await db.exec(`insert into onchain_cursors (offering_address, deploy_block, last_synced_block) values ('${B}', 1, 50900)`);
  const mixed = await visit();
  assert.deepEqual([mixed.status.missing?.from, mixed.status.offeringsNotRead], [1_001, 1]);
});

test("at the edge of the bound: 10,000 blocks give no warning, 10,001 do", async (t) => {
  const { chain, sync } = await setup(t, { head: 1_000, finalized: 1_000, deployed: { [A]: 1 } });
  await sync();
  Object.assign(chain, { finalized: 10_900, head: 11_000 });
  assert.equal((await visit()).status.missing, null);
  chain.head = 11_001;
  assert.deepEqual((await visit()).status.missing, { from: 1_001, to: 1_001, since: ISO_OF_BLOCK(1_001) });
});

test("one page view never sends more than 100 requests", async (t) => {
  const { chain, sync } = await setup(t, { head: 1_000, finalized: 1_000, deployed: { [A]: 1 } });
  await sync();
  Object.assign(chain, { finalized: 5_900, head: 6_000, maxRange: 10 }); // Alchemy Free: 10 blocks per request
  chain.calls.length = 0;
  const { status } = await visit();
  // One more call may ask for the time of the first missing block.
  assert.ok(chain.calls.length <= 101, `${chain.calls.length} requests`);
  assert.equal(status.missing?.from, 1_001);
  assert.equal(status.missing?.to, chain.read.at(-1)!.from - 1);
});

test("many visits inside the cache window make one read; the next window makes another", async (t) => {
  const { chain, sync } = await setup(t, { head: 1_100, finalized: 1_000, deployed: { [A]: 1 }, logs: [investment(1_050), investment(1_150)] });
  await sync();
  t.mock.timers.enable({ apis: ["Date"], now: 30_000_000 });
  chain.calls.length = 0;
  await Promise.all(Array.from({ length: 20 }, () => readOnChainActivity())); // together
  const once = chain.calls.length;
  assert.equal(chain.calls.filter(({ method }) => method === "eth_getLogs").length, 1);
  t.mock.timers.setTime(30_029_999);
  for (let i = 0; i < 20; i++) assert.equal((await readOnChainActivity()).events.length, 1);
  assert.equal(chain.calls.length, once);

  chain.head = 1_200;
  t.mock.timers.setTime(30_030_000);
  assert.equal((await readOnChainActivity()).events.length, 2);
  // An hour without visits: the first one afterwards must not get the old answer.
  Object.assign(chain, { head: 1_300, logs: [...chain.logs, investment(1_250)] });
  t.mock.timers.setTime(33_630_000);
  assert.equal((await readOnChainActivity()).events.length, 3);
  // A failure is shared too: while the RPC is down, visits don't pile up on it.
  chain.refuse = () => ({ status: 401 });
  t.mock.timers.setTime(33_660_000);
  await readOnChainActivity();
  const failed = chain.calls.length;
  for (let i = 0; i < 5; i++) assert.notEqual((await readOnChainActivity()).status.missing, null);
  assert.equal(chain.calls.length, failed);
});

test("the contract facts take one call, are cached too, and only final events count in the totals", async (t) => {
  const contracts = { [MBRL]: { decimals: 18, symbol: "mBRL" }, [A]: { taxaBps: BigInt(0) }, [B]: { taxaBps: BigInt(100) } };
  const { chain, sync } = await setup(t, { head: 1_100, finalized: 1_000, deployed: { [A]: 1, [B]: 1 }, logs: [investment(500), investment(1_200), investment(1_350)], contracts }, { configured: [A, B] });
  process.env.NEXT_PUBLIC_MOCKBRL_ADDRESS = MBRL;
  t.after(() => delete process.env.NEXT_PUBLIC_MOCKBRL_ADDRESS);
  await sync();
  Object.assign(chain, { finalized: 1_300, head: 1_400 });
  chain.calls.length = 0;
  const [facts] = await Promise.all([readContractFacts(), readContractFacts()]);
  assert.deepEqual(facts, { mockBrlDecimals: 18, mockBrlSymbol: "mBRL", feeBpsByOffering: [0, 100] });
  await readContractFacts();
  assert.deepEqual(chain.calls.map(({ method }) => method), ["eth_call"]);
  const { events } = await visit();
  const unit = BigInt("100000000000000000000");
  assert.deepEqual(summarize(events, facts!), { ...facts, totalRaisedWei: unit * BigInt(2), uniqueWallets: 1, feeReceivedWei: BigInt(0) });

  state.cache.clear();
  chain.refuse = () => ({ status: 401 });
  await assert.rejects(readContractFacts());
});

test("the notice warns only about blocks that are not on the page", async (t) => {
  const { sync } = await setup(t, { head: 1_100, finalized: 1_000, deployed: { [A]: 1 } });
  await sync();
  const { status } = await visit();
  for (const [locale, dict, from, to, since] of [["en", en, "1,001", "41,000", "Dec 28, 2026, 2:00 PM"], ["pt", pt, "1.001", "41.000", "28/12/2026, 14:00"]] as const) {
    state.cookies = [{ name: "niara_ui_lang", value: locale }];
    const html = async (value: SyncStatus | null) => renderToStaticMarkup(await OnChainSyncNotice({ status: value })).replaceAll("&#x27;", "'").replaceAll("&quot;", '"');
    const text = dict.partners.sync;
    assert.ok(!(await html(status)).includes('role="alert"'));
    // The sync hasn't run for a long time, or never: still no warning while every block is shown.
    assert.ok(!(await html({ ...status, lastSyncedBlock: null, lastSyncedAt: null })).includes('role="alert"'));

    const bounded = await html({ ...status, missing: { from: 1_001, to: 41_000, since: "2026-12-28T17:00:00.000Z" } });
    assert.ok(bounded.includes('role="alert"') && bounded.includes(text.missing(from, to, since)), bounded);
    const offline = await html({ ...status, lastSyncedAt: "2026-12-28T17:00:00.000Z", missing: { from: 1_001, to: null, since: null } });
    assert.ok(offline.includes(text.missingAfterSaved(from, since)), offline);
    assert.ok((await html({ ...status, offeringsNotRead: 2 })).includes(text.offeringsNotRead("2")));
    assert.ok((await html(null)).includes(text.unreadable));
  }
});
