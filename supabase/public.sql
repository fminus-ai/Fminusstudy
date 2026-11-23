-- Public Sets & Notes (Explore) for F-Minus
-- ==========================================
-- Run this once in the Supabase SQL editor (same as rls.sql / storage.sql / events.sql).
--
-- When a student makes a set or note Public, the app sends it to /api/publish. That route checks
-- the student is signed in, checks the minimum size, runs an AI review (appropriate? genuinely
-- useful for studying? matches its title?), and only then writes it here using the server's
-- service_role key. Every edit to a public set/note goes through the same check again.
--
-- Signed-in students can list what's here (that's Explore) — the material itself only via /api/publish (see the end). Nobody can write to it with the
-- browser's anon key — there are deliberately no insert/update/delete policies — so the AI check
-- can't be skipped. Items reported by 3 different students disappear from Explore.
--
-- Needs SUPABASE_SERVICE_ROLE_KEY set on the server (Render > Environment), the same key the
-- analytics dashboard uses.

create table if not exists public.public_items (
  id uuid primary key default gen_random_uuid(),
  owner uuid not null references auth.users(id) on delete cascade,
  owner_name text not null default '',
  kind text not null check (kind in ('set', 'note')),
  source_id text not null,          -- the set's / note's id inside the owner's own account
  title text not null,
  subject text not null default '',
  body jsonb not null,              -- { cards: [{term, def}] } or { content: "..." }
  size int not null default 0,      -- number of cards, or number of words
  hash text not null default '',    -- what was approved, so the app knows when it changed
  reporters uuid[] not null default '{}',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (owner, kind, source_id)
);

create index if not exists public_items_kind_updated_idx on public.public_items (kind, updated_at desc);

alter table public.public_items enable row level security;

drop policy if exists "public_items_read" on public.public_items;
create policy "public_items_read" on public.public_items
  for select to authenticated
  using (cardinality(reporters) < 3 or owner = auth.uid());

-- ---- Share-to-see (added 2026-11-22) -----------------------------------------------------------
-- Safe to run again on an existing table.
-- Search keywords the AI writes when it approves something.
alter table public.public_items add column if not exists keywords text[] not null default '{}';

-- Explore is "share to see": every 4 approved uploads unlocks it for a month. Students can still
-- list titles/subjects, but the material itself (body) is only handed out by /api/publish after
-- it checks the student has Explore unlocked — so the browser key can't read body directly.
revoke select on public.public_items from anon, authenticated;
grant select (id, owner, owner_name, kind, title, subject, size, hash, keywords, created_at, updated_at)
  on public.public_items to authenticated;
