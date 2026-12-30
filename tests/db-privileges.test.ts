import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { before, test, type TestContext } from "node:test";
import { migratedDatabase, type Database } from "./support/database";
import { postgresServer } from "./support/postgres-server";

// `npm run check:db-privileges`: the real command and the real Supabase CLI against a real Postgres.

const SQL = readFileSync("scripts/db-privileges.sql", "utf8");
let db: Database;
before(async (t) => {
  db = await migratedDatabase(t as TestContext);
});

/** What the command would name after `change`, which is undone. */
async function openedBy(change: string): Promise<string[]> {
  let opened: string[] = [];
  await db.transaction(async (tx) => {
    await tx.exec(change);
    opened = (await tx.query<{ opened: string[] }>(SQL)).rows[0].opened;
    await tx.rollback();
  });
  return opened;
}

function check(url: string) {
  return new Promise<{ status: number | null; output: string }>((resolve) => {
    const command = spawn(process.execPath, ["--import", "tsx", "scripts/check-db-privileges.ts", "--db-url", url]);
    let output = "";
    for (const stream of [command.stdout, command.stderr]) stream.on("data", (data) => (output += data));
    command.on("close", (status) => resolve({ status, output }));
  });
}

test("every migration applied: nothing is open, and the query only reads", async () => {
  await db.transaction(async (tx) => {
    await tx.exec("set transaction read only");
    const { rows } = await tx.query<{ checked: number; opened: string[] }>(SQL);
    assert.deepEqual(rows[0].opened, []);
    assert.ok(rows[0].checked > 20, `${rows[0].checked} objects`);
  });
});

for (const [name, change, expected] of [
  ["a table", "grant select on issuers to anon", "table issuers: anon has SELECT"],
  ["a table open to everyone", "grant insert, select on issuers to public", "table issuers: PUBLIC has INSERT, SELECT"],
  ["one column", "grant select (tax_id) on issuers to authenticated", "column issuers.tax_id: authenticated has SELECT"],
  ["a view", "create view later as select 1; grant select on later to anon", "view later: anon has SELECT"],
  ["a materialized view", "create materialized view later as select 1; grant select on later to anon", "materialized view later: anon has SELECT"],
  ["a partitioned table", "create table later (id int) partition by list (id); grant delete on later to anon", "table later: anon has DELETE"],
  ["a sequence", "create sequence later; grant usage on sequence later to authenticated", "sequence later: authenticated has USAGE"],
  ["a function", "grant execute on function settle_offering(uuid) to anon", "function settle_offering(uuid): anon has EXECUTE"],
  // What an object of supabase_admin looks like: that role keeps Postgres' and Supabase's defaults.
  ["a function with the built-in privileges", "create role other; grant create on schema public to other; set local role other; create function later() returns int language sql as 'select 1'; reset role", "function later(): PUBLIC has EXECUTE"],
  ["a table of another role", "create role other; grant create on schema public to other; alter default privileges for role other in schema public grant select on tables to anon; set local role other; create table later (id int); reset role", "table later: anon has SELECT"],
  ["a role that anon belongs to", "create role readers; grant readers to anon; grant select on issuers to readers", "table issuers: anon has SELECT"],
]) {
  test(`${name} left open is named`, async () => assert.deepEqual(await openedBy(change), [expected]));
}

test("a database without the API roles is an error, not a clean result", async () => {
  await assert.rejects(openedBy("alter role anon rename to someone"), /role "anon" does not exist/);
});

test("the command passes on a closed database and names an object left open", async (t) => {
  const url = `${await postgresServer(t, db)}?sslmode=disable`;
  const clean = await check(url);
  assert.equal(clean.status, 0, clean.output);
  assert.match(clean.output, /\d+ objects of schema public, none open/);

  await db.exec("grant select on issuers to anon");
  const open = await check(url);
  await db.exec("revoke select on issuers from anon");
  assert.equal(open.status, 1, open.output);
  assert.match(open.output, /^table issuers: anon has SELECT$/m);
});

test("the command fails when it can't connect, and when there is nothing to check", async (t) => {
  const empty = `${await postgresServer(t, await migratedDatabase(t, { last: 0 }))}?sslmode=disable`;
  const results = await Promise.all([check("postgresql://postgres:DB-PASSWORD@127.0.0.1:1/postgres?sslmode=disable"), check(empty)]);
  for (const { status, output } of results) {
    assert.equal(status, 1, output);
    assert.match(output, /NOT checked/);
    assert.doesNotMatch(output, /DB-PASSWORD/);
  }
});
