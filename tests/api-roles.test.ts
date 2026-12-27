import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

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

test("0021 revokes every table that the migrations create", () => {
  const read = (file: string) => readFileSync(join("supabase/migrations", file), "utf8");
  const created = readdirSync("supabase/migrations").flatMap((file) => [...read(file).matchAll(/^create table (?:if not exists )?(?:public\.)?(\w+)/gim)].map(([, name]) => name));
  const [, list] = read("0021_revoke_api_role_table_access.sql").match(/^revoke all privileges on table([^;]+?)from anon, authenticated;/m) ?? [];
  assert.deepEqual(list?.split(",").map((name) => name.trim()).sort(), created.sort());
});
