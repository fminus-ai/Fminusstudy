-- Resource Bin file storage for F-Minus
-- =====================================
-- Bin files used to live as base64 inside each user's profiles.data blob, which is capped at
-- ~2.5 MB for the WHOLE account, so a few PDFs or screenshots filled it and anything past that
-- only existed on the device it was uploaded from. Files now go to a private Storage bucket,
-- one folder per user: bin-files/<user id>/<file id>. Run this once in the Supabase SQL editor.
-- Idempotent: safe to run again.

-- 1) The bucket: private (no public URLs), 50 MB per file.
insert into storage.buckets (id, name, public, file_size_limit)
values ('bin-files', 'bin-files', false, 52428800)
on conflict (id) do update set public = false, file_size_limit = 52428800;

-- 2) Each signed-in user can only read/write/delete files inside their own folder.
drop policy if exists "bin-files: read own"   on storage.objects;
drop policy if exists "bin-files: insert own" on storage.objects;
drop policy if exists "bin-files: update own" on storage.objects;
drop policy if exists "bin-files: delete own" on storage.objects;

create policy "bin-files: read own" on storage.objects for select to authenticated
  using (bucket_id = 'bin-files' and (storage.foldername(name))[1] = auth.uid()::text);

create policy "bin-files: insert own" on storage.objects for insert to authenticated
  with check (bucket_id = 'bin-files' and (storage.foldername(name))[1] = auth.uid()::text);

create policy "bin-files: update own" on storage.objects for update to authenticated
  using (bucket_id = 'bin-files' and (storage.foldername(name))[1] = auth.uid()::text)
  with check (bucket_id = 'bin-files' and (storage.foldername(name))[1] = auth.uid()::text);

create policy "bin-files: delete own" on storage.objects for delete to authenticated
  using (bucket_id = 'bin-files' and (storage.foldername(name))[1] = auth.uid()::text);
