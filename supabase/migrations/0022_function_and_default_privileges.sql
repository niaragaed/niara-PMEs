-- ============================================================================
-- Niara-PMEs -- 0022_function_and_default_privileges
-- 0021 closed the tables. The functions were still open: Postgres lets everyone
-- (PUBLIC) execute a new function, and projects created before 2026-05-30 also
-- grant it to anon and authenticated. The same projects give those two roles
-- every new table, sequence and function.
--
-- 1. No function of schema public can be executed by PUBLIC, anon or
--    authenticated. The server calls three of them, with service_role. The
--    others are trigger functions: Postgres checks EXECUTE on those when the
--    trigger is created, not when it fires, so the triggers keep working.
-- 2. What role postgres (every migration) creates from now on gives them
--    nothing.
--
-- EXECUTE for PUBLIC is a built-in default, not an entry of schema public. A
-- default privilege set IN SCHEMA can only add to the global ones, so revoking
-- it there does nothing. It has to be revoked without IN SCHEMA, which covers
-- the functions role postgres creates in any schema.
--
-- Objects created by supabase_admin keep that role's own defaults: only that role
-- or a superuser can change them, and role postgres is neither.
--
-- Idempotent. A migration that creates a function must grant it to service_role
-- if the server calls it.
-- ============================================================================

begin;

revoke execute on all routines in schema public from public, anon, authenticated;

grant execute on function
  settle_offering(uuid),
  mark_offering_settled(uuid),
  confirm_investment(uuid, text, text)
to service_role;

alter default privileges for role postgres in schema public revoke all on tables    from public, anon, authenticated;
alter default privileges for role postgres in schema public revoke all on sequences from public, anon, authenticated;
alter default privileges for role postgres in schema public revoke all on functions from public, anon, authenticated;

alter default privileges for role postgres revoke execute on functions from public;

commit;
