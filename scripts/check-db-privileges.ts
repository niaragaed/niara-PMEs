// Fails if PUBLIC, anon or authenticated has any privilege on a table, column, view, sequence or function
// of schema public, and names each one. The migrations close all of them, but an object that another
// role creates (supabase_admin, for one) can arrive open: that role has its own default privileges, which
// role postgres can't change. Run it after each migration and before each release.
//
// Usage: npm run check:db-privileges                      the project linked with `supabase link`
//        npm run check:db-privileges -- --db-url <url>    a local Postgres (npm prints the URL)
//
// Read-only: it runs one SELECT (db-privileges.sql) through the Supabase CLI. With a linked project no
// database password is needed: the CLI uses its own login.
import { spawnSync } from "node:child_process";
import { z } from "zod";

const args = process.argv.slice(2);
const { stdout, stderr, status } = spawnSync(
  process.execPath,
  ["node_modules/supabase/dist/supabase.js", "db", "query", ...(args.length > 0 ? args : ["--linked"]), "--file", "scripts/db-privileges.sql", "--output-format", "json", "--agent", "no"],
  // Its usage statistics would be sent before it ends.
  { encoding: "utf8", env: { ...process.env, SUPABASE_TELEMETRY_DISABLED: "1" } },
);

/** Anything but this exact answer is a failure: a check that didn't run must not look like a clean one. */
const answer = z.tuple([z.object({ checked: z.int().positive(), opened: z.array(z.string()) })]).safeParse(
  (() => {
    try {
      return JSON.parse(stdout);
    } catch {
      return null;
    }
  })(),
);

if (status !== 0 || !answer.success) {
  const text = `${stdout}${stderr}`.replace(/\bpostgres(?:ql)?:\/\/\S+/g, "[database URL]").trim().slice(0, 2000);
  console.error(`Database privileges NOT checked. The Supabase CLI answered:\n${text}`);
  process.exitCode = 1;
} else {
  const [{ checked, opened }] = answer.data;
  if (opened.length > 0) {
    console.error(`Open to the public API roles:\n${opened.join("\n")}`);
    console.error("Close each one with `revoke all on <kind> <name> from public, anon, authenticated;`, as the role that owns it.");
    process.exitCode = 1;
  } else {
    console.log(`Database privileges: ${checked} objects of schema public, none open to PUBLIC, anon or authenticated.`);
  }
}
