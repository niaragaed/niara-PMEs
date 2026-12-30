import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { applyMigrations, as, migratedDatabase, type Database } from "./support/database";

// Migration 0023, against a real Postgres.

const A = `0x${"a".repeat(40)}`;
const B = `0x${"b".repeat(40)}`;
const hash = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;

const event = (block: number, logIndex: number, over: Record<string, unknown> = {}) => ({
  tx_hash: hash(block), log_index: logIndex, block_number: block, block_hash: hash(block + 1_000_000), block_timestamp: 1_700_000_000 + block,
  offering_address: A, event_name: "Aporte", investor: B, amount_wei: "100000000000000000000", shares: null, fee_wei: null, ...over,
});

async function setup(t: TestContext) {
  const db = await migratedDatabase(t);
  await db.query("insert into onchain_cursors (offering_address, deploy_block, last_synced_block) values ($1, 100, 99), ($2, 100, 99)", [A, B]);
  return db;
}
const save = (db: Database, from: number, to: number, offerings: string[], events: unknown[]) =>
  as(db, "service_role", async () => {
    const { rows } = await db.query<{ saved: number }>("select save_onchain_window($1, $2, $3, $4::jsonb) as saved", [from, to, offerings, JSON.stringify(events)]);
    return rows[0].saved;
  });
const cursor = async (db: Database, address = A) =>
  Number((await db.query<{ last: number }>("select last_synced_block as last from onchain_cursors where offering_address = $1", [address])).rows[0].last);
const count = async (db: Database) => (await db.query<{ n: number }>("select count(*)::int as n from onchain_events")).rows[0].n;

test("a window's events and cursors are saved together", async (t) => {
  const db = await setup(t);
  assert.equal(await save(db, 100, 199, [A, B], [event(150, 0), event(160, 3, { offering_address: B })]), 2);
  assert.deepEqual([await count(db), await cursor(db, A), await cursor(db, B)], [2, 199, 199]);
  assert.equal(await save(db, 200, 299, [A], []), 0);
  assert.deepEqual([await cursor(db, A), await cursor(db, B)], [299, 199]);
});

test("two equal events of one transaction are two rows", async (t) => {
  const db = await setup(t);
  assert.equal(await save(db, 100, 199, [A], [event(150, 4), event(150, 5)]), 2);
  assert.equal(await count(db), 2);
});

test("one bad event saves nothing and leaves the cursor in place", async (t) => {
  const db = await setup(t);
  const bad = [
    event(250, 1), // after the window
    event(99, 1), // before it
    event(151, 1, { offering_address: B }), // not one of the offerings being saved
    event(151, 1, { offering_address: null }),
    event(151, 1, { event_name: "Unknown" }),
    event(151, 1, { block_hash: null }),
    event(151, 1, { amount_wei: "1.5" }),
    event(151, 0, { tx_hash: hash(1), block_number: 150 }), // same position as the good one, other transaction
  ];
  for (const [index, item] of bad.entries()) {
    await assert.rejects(save(db, 100, 199, [A], [event(150, 0), item]), Error, `case ${index}`);
    assert.deepEqual([await count(db), await cursor(db)], [0, 99], `case ${index}`);
  }
  for (const [from, to, offerings] of [[199, 100, [A]], [100, 199, []]] as const) {
    await assert.rejects(save(db, from, to, [...offerings], []), /invalid arguments/);
  }
});

test("a run whose cursor was moved by another run changes nothing", async (t) => {
  const db = await setup(t);
  await save(db, 100, 199, [A, B], [event(150, 0)]);
  const conflict = { code: "PT409" };
  await assert.rejects(save(db, 100, 199, [A, B], [event(150, 0)]), conflict); // the same window again
  await assert.rejects(save(db, 100, 149, [A], []), conflict); // would move the cursor back
  await assert.rejects(save(db, 201, 299, [A], []), conflict); // would skip block 200
  await save(db, 200, 299, [A], []);
  await assert.rejects(save(db, 300, 399, [A, B], []), conflict); // only one of the two is there
  await assert.rejects(save(db, 300, 399, [A, `0x${"c".repeat(40)}`], []), conflict); // no such cursor
  assert.deepEqual([await count(db), await cursor(db, A), await cursor(db, B)], [1, 299, 199]);
});

test("reading a range again keeps the saved events, and refuses a different one", async (t) => {
  const db = await setup(t);
  await save(db, 100, 199, [A], [event(150, 0)]);
  const rewind = () => db.query("update onchain_cursors set last_synced_block = 99 where offering_address = $1", [A]);
  await rewind();
  assert.equal(await save(db, 100, 199, [A], [event(150, 0), event(160, 0)]), 1);
  await rewind();
  await assert.rejects(save(db, 100, 199, [A], [event(150, 0, { amount_wei: "1" })]), /differs from the chain/);
  assert.deepEqual([await count(db), await cursor(db)], [2, 99]);
});

test("only service_role reaches the new storage, and row level security is on", async (t) => {
  for (const automaticGrants of [true, false]) {
    // Also when 0022 was not applied: 0023 must not depend on it.
    const db = await migratedDatabase(t, { automaticGrants, skip: [22] });
    const { rows } = await db.query(`
      select relname, relrowsecurity as rls,
             has_table_privilege('service_role', oid, 'select') and has_table_privilege('service_role', oid, 'insert') as server,
             has_table_privilege('anon', oid, 'select, insert, update, delete, truncate, references, trigger') as anon,
             has_table_privilege('authenticated', oid, 'select, insert, update, delete, truncate, references, trigger') as authenticated
      from pg_class where relname in ('onchain_events', 'onchain_cursors') and relkind = 'r' order by 1`);
    const open = { rls: true, server: true, anon: false, authenticated: false };
    assert.deepEqual(rows, [{ relname: "onchain_cursors", ...open }, { relname: "onchain_events", ...open }]);
    for (const role of ["anon", "authenticated"] as const) {
      await assert.rejects(as(db, role, () => db.query("select save_onchain_window(1, 2, array['x'], '[]')")), /permission denied for function/);
    }
  }
});

test("0022 and 0023 leave what the code in production uses as it was", async (t) => {
  const db = await migratedDatabase(t, { last: 21 });
  // The two writes the previous version of src/lib/web3/events.ts makes, as service_role.
  const oldSync = (block: number) =>
    as(db, "service_role", async () => {
      await db.query(
        `insert into onchain_events_cache (tipo, oferta_address, oferta_index, tx_hash, block_number) values ('Aporte', $1, 0, $2, $3)
         on conflict (tx_hash, oferta_address, tipo) do update set block_number = excluded.block_number`,
        [A, hash(block), block],
      );
      await db.query("insert into onchain_sync_state (id, last_synced_block) values (1, $1) on conflict (id) do update set last_synced_block = excluded.last_synced_block", [block]);
      return (await db.query("select block_number from onchain_events_cache order by 1")).rows.length;
    });
  assert.equal(await oldSync(1), 1);
  await applyMigrations(db, 22, 22);
  assert.equal(await oldSync(2), 2);
  await applyMigrations(db, 23, 23);
  assert.equal(await oldSync(3), 3);
});
