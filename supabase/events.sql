-- Usage analytics for F-Minus
-- =============================
-- Run this once in the Supabase SQL editor (same as rls.sql). Adds an `events` table that the
-- app writes to on the user's own behalf (page views, button clicks, study results, session
-- length, theme/settings at the time) and that ONLY the server-side analytics API can read back
-- (via the service_role key, never exposed to the browser) — so no signed-in user can query
-- another user's activity through the public anon key, and the /api/analytics route only ever
-- returns aggregated counts/averages, never a per-user breakdown, by design (see that route's
-- own comments).
--
-- One row per event:
--   id         bigint      auto-incrementing
--   user_id    uuid        auth.uid() of whoever logged it (nullable — an event fired before
--                           sign-in, if that's ever added, just won't group into anyone's account)
--   session_id text        a random id generated once per page load/app open, client-side —
--                           lets duration be computed as (max ts - min ts) grouped by this,
--                           without needing an explicit "session end" event that a closed tab
--                           or lost connection could just never send
--   event_name text        e.g. "page_view", "button_click", "study_session_completed",
--                           "theme_changed", "session_heartbeat"
--   metadata   jsonb       whatever's specific to that event (page name, button id, score, ...)
--   context    jsonb       the small set of app-wide settings active when it fired (theme,
--                           dark/light, minimal mode) — bundled onto every row so a question like
--                           "does theme affect study performance" is a GROUP BY on this column,
--                           no join required against a separate settings-history table
--   created_at timestamptz when it fired

create table if not exists public.events (
  id bigint generated always as identity primary key,
  user_id uuid references auth.users(id),
  session_id text not null,
  event_name text not null,
  metadata jsonb not null default '{}'::jsonb,
  context jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists events_event_name_idx on public.events (event_name);
create index if not exists events_created_at_idx on public.events (created_at);
create index if not exists events_session_id_idx on public.events (session_id);

alter table public.events enable row level security;

-- A signed-in user may INSERT events tagged with their own user_id (or null, if you ever log
-- pre-sign-in events) — this is what lets the app's own tracking calls work at all.
drop policy if exists "events_insert_own" on public.events;
create policy "events_insert_own" on public.events
  for insert with check (user_id is null or auth.uid() = user_id);

-- Deliberately NO select/update/delete policy for the anon-key role: with RLS on and no matching
-- policy, those are denied outright, so nobody can browse the events table (their own activity
-- or anyone else's) through the public key. Reporting happens exclusively through
-- /api/analytics, which uses the service_role key (bypasses RLS) and only ever returns
-- aggregates — see that route for the actual access gate (a separate secret, not Supabase auth,
-- since this is research access for the app's owner, not a per-user feature).
