-- ============================================================================
-- Niara-PMEs -- 0021_revoke_api_role_table_access
-- Projects created before 2026-05-30, production among them, granted anon and
-- authenticated every privilege on each new table. Row level security (on, no
-- policies) was then the only barrier, and it doesn't cover TRUNCATE.
--
-- The site never reads or writes these tables with those roles: the anon key and
-- the user's session are only used for Auth, and every table and function call
-- goes through the server with service_role. tests/api-roles.test.ts checks it.
--
-- Idempotent: revoking a privilege that isn't there does nothing. A future
-- migration that creates a table on an old project must revoke it too.
-- ============================================================================

begin;

revoke all privileges on table
  issuers,
  offerings,
  investors,
  investments,
  payment_events,
  onchain_events_cache,
  onchain_sync_state
from anon, authenticated;

commit;
