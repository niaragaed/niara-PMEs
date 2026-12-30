import { readdirSync, readFileSync } from "node:fs";
import type { TestContext } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";

export type Database = PGlite;

// What a Supabase project has before the first migration, reduced to what the migrations use.
const SUPABASE = `
  create role anon nologin;
  create role authenticated nologin;
  create role service_role nologin bypassrls;
  grant usage on schema public to anon, authenticated, service_role;
  create schema auth;
  create table auth.users (id uuid primary key);
  create schema storage;
  create table storage.buckets (id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
  create table storage.objects (id uuid primary key, bucket_id text, name text);
`;

// Projects created before 2026-05-30, production among them, also give the API roles everything new.
const AUTOMATIC_GRANTS = ["tables", "sequences", "functions"]
  .map((kind) => `alter default privileges for role postgres in schema public grant all on ${kind} to anon, authenticated, service_role;`)
  .join("\n");

/** Applies the real migration files numbered `from` to `to`. */
export async function applyMigrations(db: Database, from: number, to: number, skip: number[] = []): Promise<void> {
  for (const file of readdirSync("supabase/migrations").sort()) {
    const number = Number(file.slice(0, 4));
    if (number >= from && number <= to && !skip.includes(number)) await db.exec(readFileSync(`supabase/migrations/${file}`, "utf8"));
  }
}

/** An in-memory Postgres shaped like a Supabase project, with the migrations up to number `last`. */
export async function migratedDatabase(t: TestContext, { last = 9999, skip = [] as number[], automaticGrants = true } = {}): Promise<Database> {
  const db = await PGlite.create({ extensions: { pgcrypto } });
  t.after(() => db.close());
  await db.exec(SUPABASE + (automaticGrants ? AUTOMATIC_GRANTS : ""));
  await applyMigrations(db, 1, last, skip);
  return db;
}

/** Runs `run` as one of the API roles, the way PostgREST does. */
export async function as<T>(db: Database, role: "anon" | "authenticated" | "service_role", run: () => Promise<T>): Promise<T> {
  await db.exec(`set role ${role}`);
  try {
    return await run();
  } finally {
    await db.exec("reset role");
  }
}

/** The most rows the Supabase API returns, whatever the query asks for. */
const API_ROW_LIMIT = 1000;

type Hook = (operation: string, moment: "before" | "after") => unknown;

/**
 * Stands in for the service_role Supabase client (set it as `state.admin`), over a real Postgres.
 * Covers only what the sync uses. `hook` runs around every request: throwing before it means the
 * request never arrived, and throwing after it means the answer was lost.
 */
export function databaseClient(db: Database, hook: Hook = () => {}) {
  type Answer = { data: unknown; error: { message: string; code?: string } | null };

  async function run(operation: string, sql: string, params: unknown[], pick: (rows: Record<string, unknown>[]) => unknown): Promise<Answer> {
    try {
      await hook(operation, "before");
      // One transaction per request, like the API.
      const rows = await db.transaction(async (tx) => {
        await tx.exec("set local role service_role");
        return (await tx.query<Record<string, unknown>>(sql, params)).rows;
      });
      await hook(operation, "after");
      // JSON has no dates.
      return { data: pick(JSON.parse(JSON.stringify(rows))), error: null };
    } catch (error) {
      const { message, code } = error as { message: string; code?: string };
      return { data: null, error: { message, code } };
    }
  }

  const thenable = (start: () => Promise<Answer>) => {
    const builder = {
      abortSignal: () => builder,
      then: <T>(resolve: (answer: Answer) => T, reject?: (error: unknown) => T) => start().then(resolve, reject),
    };
    return builder;
  };

  return {
    from(table: string) {
      const where: string[] = [];
      const order: string[] = [];
      const params: unknown[] = [];
      let columns = "*";
      let page = `limit ${API_ROW_LIMIT}`;
      const select = () =>
        run(`select ${table}`, `select ${columns} from ${table}${where.length ? ` where ${where.join(" and ")}` : ""}${order.length ? ` order by ${order.join(", ")}` : ""} ${page}`, params, (rows) => rows);
      const builder = {
        select: (list: string) => ((columns = list), builder),
        eq: (column: string, value: unknown) => (where.push(`${column} = $${params.push(value)}`), builder),
        /** Only `.not(column, "is", null)`. */
        not: (column: string) => (where.push(`${column} is not null`), builder),
        order: (column: string, options?: { ascending: boolean }) => (order.push(`${column}${options?.ascending === false ? " desc" : ""}`), builder),
        range: (from: number, to: number) => ((page = `limit ${Math.min(API_ROW_LIMIT, to - from + 1)} offset ${from}`), builder),
        maybeSingle: () => thenable(async () => { const { data, error } = await select(); return { data: (data as unknown[] | null)?.[0] ?? null, error }; }),
        abortSignal: () => builder,
        then: <T>(resolve: (answer: Answer) => T, reject?: (error: unknown) => T) => select().then(resolve, reject),
        upsert: (input: Record<string, unknown> | Record<string, unknown>[], { onConflict = "id", ignoreDuplicates = false } = {}) => {
          const rows = [input].flat();
          const names = Object.keys(rows[0]);
          const values = rows.flatMap((row) => names.map((name) => row[name]));
          const tuples = rows.map((_, r) => `(${names.map((_, c) => `$${r * names.length + c + 1}`).join(", ")})`);
          const action = ignoreDuplicates ? "nothing" : `update set ${names.map((name) => `${name} = excluded.${name}`).join(", ")}`;
          return thenable(() => run(`upsert ${table}`, `insert into ${table} (${names.join(", ")}) values ${tuples.join(", ")} on conflict (${onConflict}) do ${action}`, values, () => null));
        },
      };
      return builder;
    },
    rpc(name: string, args: Record<string, unknown>) {
      const names = Object.keys(args);
      const values = Object.values(args).map((value) => (Array.isArray(value) && typeof value[0] !== "string" ? JSON.stringify(value) : value));
      return thenable(() => run(`rpc ${name}`, `select ${name}(${names.map((n, i) => `${n} => $${i + 1}`).join(", ")}) as result`, values, (rows) => rows[0].result));
    },
  };
}
