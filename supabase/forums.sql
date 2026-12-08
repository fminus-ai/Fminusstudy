-- Forums (Explore → Forums) for F-Minus
-- ======================================
-- Run this once in the Supabase SQL editor (same as public.sql / events.sql). Safe to run again.
--
-- Students post questions/discussions and reply to each other. Everything goes through
-- /api/forums, which checks the student is signed in, blocks contact info, runs an AI
-- moderation check (appropriate for ages 12-18, not spam) and only then writes here with the
-- server's service_role key. The browser key can't read or write this table at all — there are
-- deliberately no policies — so moderation can't be skipped. A post reported by 3 different
-- students is hidden automatically (and every report emails the team).

create table if not exists public.forum_posts (
  id uuid primary key default gen_random_uuid(),
  owner uuid not null references auth.users(id) on delete cascade,
  owner_name text not null default '',
  parent uuid references public.forum_posts(id) on delete cascade, -- null = a thread, else a reply
  topic text not null default 'General',
  title text not null default '',     -- threads only
  body text not null,
  reply_count int not null default 0,  -- threads only
  last_activity timestamptz not null default now(),
  reporters uuid[] not null default '{}',
  created_at timestamptz not null default now()
);

create index if not exists forum_posts_threads_idx on public.forum_posts (last_activity desc) where parent is null;
create index if not exists forum_posts_parent_idx on public.forum_posts (parent, created_at);
create index if not exists forum_posts_owner_idx on public.forum_posts (owner, created_at desc);

alter table public.forum_posts enable row level security;
revoke all on public.forum_posts from anon, authenticated;

notify pgrst, 'reload schema';
