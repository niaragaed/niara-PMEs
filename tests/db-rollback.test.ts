import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { as, migratedDatabase, type Database } from "./support/database";

// The rollbacks in docs/preview-environment.md, taken from the document and run on a real Postgres. None
// of them may open anything to the public API roles.

const section = readFileSync("docs/preview-environment.md", "utf8").split("\n### Rollback\n")[1].split(/\n##+ /)[0];

/** The SQL that the document gives to undo one migration. */
function rollback(migration: string): string[] {
  const entry = section.split(/\n(?=- \*\*`)/).find((text) => text.trimStart().startsWith(`- **\`${migration}\``));
  assert.ok(entry, `no rollback for ${migration}`);
  return [...entry.matchAll(/`((?:grant|revoke|alter|create|drop|update) [^`]+;)`/g)].map(([, sql]) => sql.replace(/\s+/g, " "));
}

/** The functions of schema public that `role` can run, and the tables it can use. */
async function reach(db: Database, role: string): Promise<string[]> {
  const { rows } = await db.query<{ name: string }>(
    `select oid::regprocedure::text as name from pg_proc where pronamespace = 'public'::regnamespace and has_function_privilege($1, oid, 'execute')
     union all
     select oid::regclass::text from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r'
       and has_table_privilege($1, oid, 'select, insert, update, delete, truncate, references, trigger') order by 1`,
    [role],
  );
  return rows.map(({ name }) => name);
}
async function assertClosed(db: Database) {
  // They also have everything PUBLIC has.
  for (const role of ["anon", "authenticated"]) assert.deepEqual(await reach(db, role), [], role);
}

test("no rollback grants anything to PUBLIC, anon or authenticated", () => {
  const statements = ["0018", "0019", "0020", "0021", "0022", "0023", "0024"].flatMap(rollback);
  assert.ok(statements.length >= 6, `${statements.length} statements`);
  for (const sql of statements) assert.doesNotMatch(sql, /\b(?:to|for)\b[^;]*\b(?:public|anon|authenticated)\b(?!\.)|<ROLES>|default privileges/i, sql);
});

test("0022: granting the one function gives the server its call back and opens nothing", async (t) => {
  const db = await migratedDatabase(t);
  const [template, ...others] = rollback("0022");
  assert.deepEqual(others, []);

  for (const [name, types, call] of [
    ["settle_offering", "uuid", "settle_offering(gen_random_uuid())"],
    ["mark_offering_settled", "uuid", "mark_offering_settled(gen_random_uuid())"],
    ["confirm_investment", "uuid, text, text", "confirm_investment(gen_random_uuid(), 'k', 'r')"],
    ["take_rpc_quota", "text, integer, integer, text, integer, integer, integer, integer", "take_rpc_quota('sync', 1, 1)"],
    ["take_public_read", "text, integer, integer, integer, integer", "take_public_read('offerings', 12, 2, 26, 26)"],
  ]) {
    const denied = { message: `permission denied for function ${name}` };
    const server = () => as(db, "service_role", () => db.query(`select ${call}`)).then(() => "ran", (error: Error) => error.message);
    await db.exec(`revoke execute on function ${name}(${types}) from service_role`);
    assert.equal(await server(), denied.message);

    await db.exec(template.replace("<name>", name).replace("<types>", types));
    assert.doesNotMatch(await server(), /permission denied/); // it ran: the offering it asks for doesn't exist
    for (const role of ["anon", "authenticated"] as const) await assert.rejects(as(db, role, () => db.query(`select ${call}`)), denied);
    await assertClosed(db);
  }
});

test("0021: granting the one table gives the server its access back and opens nothing", async (t) => {
  const db = await migratedDatabase(t);
  const [template, ...others] = rollback("0021");
  assert.deepEqual(others, []);
  const read = (role: "anon" | "authenticated" | "service_role") => as(db, role, () => db.query("select id from issuers"));
  await db.exec("revoke all on issuers from service_role");
  await assert.rejects(read("service_role"), /permission denied for table issuers/);
  await db.exec(template.replace("<table>", "issuers"));
  await read("service_role");
  for (const role of ["anon", "authenticated"] as const) await assert.rejects(read(role), /permission denied for table issuers/);
  await assertClosed(db);
});

test("0024 and 0023: the rollbacks run, in that order, and open nothing", async (t) => {
  const db = await migratedDatabase(t);
  const before = await reach(db, "service_role");
  for (const sql of [...rollback("0024"), ...rollback("0023")]) await db.exec(sql);
  await assertClosed(db);
  const gone = before.filter((name) => !/rpc|public_read|^onchain_(?:events|cursors)$|save_onchain_window/.test(name));
  assert.deepEqual(await reach(db, "service_role"), gone);
});
