-- ============================================================================
-- Niara-PMEs -- 0018_service_role_grants
-- Supabase projects created since 2026-05-30 no longer grant the API roles any
-- access to new tables. Without these grants, every read and write of the
-- server (admin client, src/lib/supabase/admin.ts) fails on a new project with
-- "permission denied for table ..." (42501).
--
-- Only service_role: anon and authenticated never read these tables directly,
-- and row level security (no policies) keeps denying them.
--
-- Idempotent. On a project that already has the old automatic grants it changes
-- nothing. A future migration that creates a table must grant it too.
-- ============================================================================

begin;

grant usage on schema public to service_role;

grant select, insert, update, delete on table
  issuers,
  offerings,
  investors,
  investments,
  payment_events,
  onchain_events_cache,
  onchain_sync_state
to service_role;

grant execute on function
  settle_offering(uuid),
  mark_offering_settled(uuid),
  confirm_investment(uuid, text, text)
to service_role;

commit;
