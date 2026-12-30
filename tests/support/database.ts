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
