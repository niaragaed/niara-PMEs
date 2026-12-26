-- ============================================================================
-- Niara-PMEs -- 0020_no_public_logo_listing
-- Drops a policy that was created by hand in the production dashboard:
--   "Leitura publica das logos" (SELECT on storage.objects)
--
-- A SELECT policy lets anyone holding the anon key LIST the bucket, and every
-- path starts with an account id. A public bucket serves a file by its URL
-- without any policy, and the server lists with service_role, which bypasses
-- RLS, so nothing in the site needs it.
--
-- Idempotent: does nothing where the policy doesn't exist.
-- ============================================================================

drop policy if exists "Leitura publica das logos" on storage.objects;
