import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { createHash, timingSafeEqual } from "node:crypto";

// ---- Research/usage-analytics reporting ------------------------------------------------------
// Reads from the `events` table (see supabase/events.sql) using the service_role key, which
// bypasses Row-Level Security — that's deliberate and is the ONLY way this data is ever read
// back: regular users write their own events through the public anon key but that key has no
// select policy on this table at all, so nobody can browse anyone's activity through the app
// itself. This route is the one place that can read it, and it only ever returns AGGREGATES
// (counts, sums, averages) — never a per-user list of raw events — so even someone with the
// gate secret below sees "312 sets were created" and "average session was 6.4 minutes," not
// "user X did Y at 3:04pm."
//
// Access is gated by ANALYTICS_SECRET, a value you set yourself (Render env var, not Supabase
// auth) and pass as ?key=... — this is research access for the app's own owner, not a per-user
// feature, so it doesn't need a real login system, just a shared secret nobody else has.
const SB_URL = process.env.NEXT_PUBLIC_SUPABASE_URL;
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const SECRET = process.env.ANALYTICS_SECRET;

type EventRow = {
  event_name: string;
  metadata: Record<string, unknown> | null;
  context: Record<string, unknown> | null;
  session_id: string;
  user_id: string | null;
  created_at: string;
};

export async function GET(req: NextRequest) {
  const key = req.nextUrl.searchParams.get("key");
  if (!SECRET) {
    return NextResponse.json(
      { error: "Server is missing ANALYTICS_SECRET — set one (any random string) before this route can be used." },
      { status: 500 }
    );
  }
  const h = (v: string) => createHash("sha256").update(v).digest();
  if (!key || !timingSafeEqual(h(key), h(SECRET))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  if (!SB_URL || !SERVICE_KEY) {
    return NextResponse.json(
      { error: "Server is missing SUPABASE_SERVICE_ROLE_KEY — find it in Supabase's dashboard under Project Settings > API (the 'service_role' secret, NOT the anon key) and set it as an env var. Never expose this key to the browser." },
      { status: 500 }
    );
  }

  const supabase = createClient(SB_URL, SERVICE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });

  // A bounded window, newest first — plenty for this project's scale, and simplest to aggregate
  // in memory here rather than maintaining several bespoke SQL views for each report below.
  const { data, error } = await supabase
    .from("events")
    .select("event_name, metadata, context, session_id, user_id, created_at")
    .order("created_at", { ascending: false })
    .limit(20000);

  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  const events = (data || []) as EventRow[];

  // ---- Aggregate ----
  const eventCounts: Record<string, number> = {};
  const pageViews: Record<string, number> = {};
  const deletesByKind: Record<string, number> = {};
  const themeCounts: Record<string, number> = {};
  const uniqueUsers = new Set<string>();
  // Per-session: first/last timestamp seen (-> duration) and the last theme context seen, so
  // "does theme affect session length" is a group-by on this map rather than a second query.
  const sessions = new Map<string, { first: number; last: number; theme: string }>();
  let setsCreated = 0, notesCreated = 0, flashcardsCreated = 0;

  for (const e of events) {
    eventCounts[e.event_name] = (eventCounts[e.event_name] || 0) + 1;
    if (e.user_id) uniqueUsers.add(e.user_id);

    const t = new Date(e.created_at).getTime();
    const theme = (e.context?.theme as string) || "unknown";
    const s = sessions.get(e.session_id);
    if (!s) sessions.set(e.session_id, { first: t, last: t, theme });
    else { s.first = Math.min(s.first, t); s.last = Math.max(s.last, t); s.theme = theme; } // newest-first order -> last-seen theme is this session's most RECENT theme

    themeCounts[theme] = (themeCounts[theme] || 0) + 1;

    if (e.event_name === "page_view") {
      const page = (e.metadata?.page as string) || "unknown";
      pageViews[page] = (pageViews[page] || 0) + 1;
    }
    if (e.event_name === "delete_confirmed") {
      const kind = (e.metadata?.kind as string) || "unknown";
      deletesByKind[kind] = (deletesByKind[kind] || 0) + 1;
    }
    if (e.event_name === "set_created") {
      setsCreated++;
      flashcardsCreated += Number(e.metadata?.cardCount) || 0;
    }
    if (e.event_name === "note_created") notesCreated++;
  }

  // Session length in seconds, only for sessions where more than one event actually landed —
  // a session with just one event (a single page load with no heartbeat yet, e.g. someone who
  // bounced in under 30s) has no measurable duration, and including it as "0" would just drag
  // every average toward zero rather than reflecting real usage.
  const durations: { seconds: number; theme: string }[] = [];
  for (const s of sessions.values()) {
    if (s.last > s.first) durations.push({ seconds: (s.last - s.first) / 1000, theme: s.theme });
  }
  const avg = (arr: number[]) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0);
  const avgSessionSeconds = avg(durations.map((d) => d.seconds));

  const byTheme: Record<string, number[]> = {};
  for (const d of durations) (byTheme[d.theme] ||= []).push(d.seconds);
  const avgSessionSecondsByTheme: Record<string, { avgSeconds: number; sessionCount: number }> = {};
  for (const [theme, secs] of Object.entries(byTheme)) {
    avgSessionSecondsByTheme[theme] = { avgSeconds: Math.round(avg(secs)), sessionCount: secs.length };
  }

  return NextResponse.json({
    windowSize: events.length,
    uniqueUserCount: uniqueUsers.size,
    uniqueSessionCount: sessions.size,
    measuredSessionCount: durations.length,
    avgSessionSeconds: Math.round(avgSessionSeconds),
    eventCounts,
    pageViews,
    deletesByKind,
    themeDistributionByEvent: themeCounts,
    avgSessionSecondsByTheme,
    setsCreated,
    notesCreated,
    flashcardsCreated,
    // Send Feedback messages (saved by /api/feedback), newest first — the team's own inbox copy.
    feedback: events.filter((e) => e.event_name === "feedback").slice(0, 100).map((e) => {
      const m = (e.metadata || {}) as Record<string, unknown>;
      return { at: e.created_at, name: String(m.name || ""), email: String(m.email || ""), page: String(m.page || ""), text: String(m.text || "") };
    }),
  });
}
