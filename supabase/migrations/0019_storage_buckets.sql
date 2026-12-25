-- ============================================================================
-- Niara-PMEs -- 0019_storage_buckets
-- The two Storage buckets, until now created by hand in the dashboard (the
-- comment in 0011 saying that a migration can't create one is wrong).
--
-- The settings are the ones the code already enforces before every upload:
--   issuer-logos    public, 2 MB, JPEG/PNG/WebP (src/lib/storage/issuer-logo.ts)
--   issuer-banners  public, 3 MB, JPEG/PNG/WebP (src/lib/storage/issuer-banner.ts)
-- Public because the pages use the public URL (/storage/v1/object/public/...).
-- tests/storage-buckets.test.ts fails if this file and the code disagree.
--
-- No policy on storage.objects on purpose: only the server writes and lists
-- (service_role bypasses RLS), and a public bucket needs none to serve a file.
--
-- Idempotent: an existing bucket keeps its files and gets these settings.
-- ============================================================================

begin;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values
  ('issuer-logos',   'issuer-logos',   true, 2097152, array['image/jpeg', 'image/png', 'image/webp']),
  ('issuer-banners', 'issuer-banners', true, 3145728, array['image/jpeg', 'image/png', 'image/webp'])
on conflict (id) do update set
  public             = excluded.public,
  file_size_limit    = excluded.file_size_limit,
  allowed_mime_types = excluded.allowed_mime_types;

commit;
