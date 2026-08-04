-- Row-Level Security for F-Minus
-- =================================
-- The browser talks to Supabase with the PUBLIC anon key. That key is safe to expose ONLY
-- because Row-Level Security decides what each request may read/write. If RLS is off (or a
-- policy is missing) on `profiles`, anyone with the anon key — i.e. anyone who opens the
-- site — can read and overwrite EVERY user's data blob. So RLS on this table is the entire
-- server-side security model. Run this in the Supabase SQL editor.
--
-- The app stores one row per user in public.profiles:
--   id   uuid  -> equals the authenticated user's id (auth.uid()), FK to auth.users
--   data jsonb -> that user's whole app state (sets, notes, xp, ...)
-- Access it via .from("profiles").select("data").eq("id", userId) and .upsert({ id, data }).


-- 1) INSPECT: is RLS on, and what policies exist right now? ----------------------------------
-- rls_enabled should be true. You want SELECT, INSERT and UPDATE policies, each scoped to
-- auth.uid() = id. If rls_enabled is false or the list is empty, you are currently exposed.
select relname as table, relrowsecurity as rls_enabled
from pg_class
where relname = 'profiles';

select policyname, cmd, qual as using_expr, with_check
from pg_policies
where schemaname = 'public' and tablename = 'profiles'
order by cmd;


-- 2) ENFORCE: turn RLS on and (re)create the correct policies. -------------------------------
-- Idempotent: DROP ... IF EXISTS then CREATE, so running it again just resets to known-good.
alter table public.profiles enable row level security;

-- A user may read only their own row.
drop policy if exists "profiles_select_own" on public.profiles;
create policy "profiles_select_own" on public.profiles
  for select using (auth.uid() = id);

-- A user may create only their own row (the id must be theirs).
drop policy if exists "profiles_insert_own" on public.profiles;
create policy "profiles_insert_own" on public.profiles
  for insert with check (auth.uid() = id);

-- A user may update only their own row, and can't reassign it to someone else.
drop policy if exists "profiles_update_own" on public.profiles;
create policy "profiles_update_own" on public.profiles
  for update using (auth.uid() = id) with check (auth.uid() = id);

-- No DELETE policy is defined on purpose: with RLS on, any command without a matching policy
-- is denied, so profile rows can't be deleted through the anon key. Add one only if you build
-- an in-app "delete my account" flow.

-- NOTE: if public.profiles.id is TEXT rather than UUID, change `auth.uid() = id` to
-- `auth.uid()::text = id` in all three policies above, or the comparison will error.


-- 3) VERIFY AGAIN: re-run the two SELECTs from step 1. You should now see rls_enabled = true
-- and three policies (select/insert/update), each with using/with_check = (auth.uid() = id).
