import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { as, migratedDatabase } from "./support/database";

// Migration 0021 takes every table privilege from anon and authenticated. These checks fail if code
// starts to need one.

const sources = readdirSync("src", { recursive: true, encoding: "utf8" })
  .filter((path) => /\.tsx?$/.test(path))
  .map((path) => ({ path: path.replaceAll("\\", "/"), code: readFileSync(join("src", path), "utf8").replace(/^\s*\/\/.*$/gm, "") }));

test("clients holding the anon key or a user's session are only used for Auth", () => {
  // The only files that build one. Every other client is createAdminClient (service_role).
  const builders = sources.filter(({ code }) => /^import (?!type ).*from "@supabase\/(ssr|supabase-js)"/m.test(code)).map(({ path }) => path).sort();
  assert.deepEqual(builders, ["lib/supabase/admin.ts", "lib/supabase/client.ts", "lib/supabase/server.ts", "proxy.ts"]);

  let users = 0;
  for (const { path, code } of sources) {
    if (!/from "@\/lib\/supabase\/(client|server)"|createServerClient\(/.test(code) || /^lib\/supabase\//.test(path)) continue;
    users += 1;
    // Each such client is kept in `supabase`, and every use of that name is `supabase.auth.`.
    const kept = code.match(/const \[?supabase\]? = [^\n]*(createClient|createServerSupabaseClient|createServerClient)\b/g) ?? [];
    const built = code.match(/(?<!function )\b(createClient|createServerSupabaseClient|createServerClient|createBrowserClient)\(/g) ?? [];
    assert.equal(kept.length, built.length, `${path}: a client is not kept in "supabase"`);
    // ("supabase/" and "supabase-js" are import paths, not the variable.)
    const other = code.split("\n").filter((line) => /\bsupabase\b(?!\.auth\.|\]? = |[/-])/.test(line));
    assert.deepEqual(other, [], `${path}: the client is used outside Auth`);
  }
  assert.ok(users > 10, "the scan found too few files");
});

test("no code calls the database API directly", () => {
  for (const { path, code } of sources) assert.doesNotMatch(code, /\/(rest|graphql|realtime)\/v1/, path);
});

test("every table that the migrations create is revoked from anon and authenticated", () => {
  const files = readdirSync("supabase/migrations").map((file) => readFileSync(join("supabase/migrations", file), "utf8"));
  const names = (pattern: RegExp) => files.flatMap((sql) => [...sql.matchAll(pattern)].flatMap(([, list]) => list.split(",").map((name) => name.trim()))).sort();
  const created = names(/^create table (?:if not exists )?(?:public\.)?(\w+)/gim);
  assert.deepEqual(names(/^revoke all (?:privileges )?on table([^;]+?)from (?:public, )?anon, authenticated;/gm), created);
});

const API_ROLES = ["public", "anon", "authenticated"];

/** The functions of schema public that one of the API roles, or everyone, can run. */
const OPEN_FUNCTIONS = `
  select p.oid::regprocedure::text as function, r.role
  from pg_proc p cross join (values ('public'), ('anon'), ('authenticated')) as r(role)
  where p.pronamespace = 'public'::regnamespace and has_function_privilege(r.role, p.oid, 'execute')
  order by 1, 2`;

for (const automaticGrants of [true, false]) {
  const project = automaticGrants ? "a project with the automatic grants" : "a new project";

  test(project, async (t) => {
    const db = await migratedDatabase(t, { automaticGrants });

    await t.test("only service_role can run the functions", async () => {
      assert.deepEqual((await db.query(OPEN_FUNCTIONS)).rows, []);

      // Every function the server calls, read from the code.
      const called = [...new Set(sources.flatMap(({ code }) => [...code.matchAll(/\.rpc\(\s*"(\w+)"/g)].map(([, name]) => name)))];
      assert.ok(called.length >= 3, "the scan found too few calls");
      for (const name of called) {
        const { rows } = await db.query("select has_function_privilege('service_role', oid, 'execute') as allowed from pg_proc where pronamespace = 'public'::regnamespace and proname = $1", [name]);
        assert.deepEqual(rows, [{ allowed: true }], name);
      }
      const denied = as(db, "anon", () => db.query("select settle_offering(gen_random_uuid())"));
      await assert.rejects(denied, /permission denied for function settle_offering/);
    });

    await t.test("a new table, sequence or function gives the API roles nothing", async () => {
      await db.exec(`
        create table later_table (id int);
        create sequence later_sequence;
        create function later_function() returns int language sql as 'select 1';
        create schema elsewhere;
        create function elsewhere.later_function() returns int language sql as 'select 1';`);
      for (const role of API_ROLES) {
        const { rows } = await db.query(
          `select has_function_privilege($1, 'later_function()', 'execute') as function,
                  has_function_privilege($1, 'elsewhere.later_function()', 'execute') as elsewhere`,
          [role],
        );
        assert.deepEqual(rows, [{ function: false, elsewhere: false }], role);
        if (role === "public") continue; // has_table_privilege doesn't take PUBLIC; the roles below inherit from it.
        const objects = await db.query(
          `select has_table_privilege($1, 'later_table', 'select, insert, update, delete, truncate, references, trigger') as "table",
                  has_sequence_privilege($1, 'later_sequence', 'usage, select, update') as sequence`,
          [role],
        );
        assert.deepEqual(objects.rows, [{ table: false, sequence: false }], role);
      }
    });
  });
}

test("the triggers still run for service_role", async (t) => {
  const db = await migratedDatabase(t);
  const insert = "insert into issuers (legal_name, tax_id, annual_revenue_cents) values ('Test', '00000000000000', 1) returning id";
  const { rows } = await as(db, "service_role", () => db.query<{ id: string }>(insert));
  const offering = `insert into offerings (issuer_id, target_min_cents, base_cap_cents, hard_cap_cents, opens_at, closes_at) values ('${rows[0].id}', 1, 100, 100, now(), now() + interval '1 day') returning id`;
  const created = await as(db, "service_role", () => db.query<{ id: string }>(offering));
  await as(db, "service_role", () => db.query("update offerings set status = status where id = $1", [created.rows[0].id]));
});
