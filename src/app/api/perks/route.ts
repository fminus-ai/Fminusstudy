import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";

// ---- Profile-picture perks that can't be decided in the browser ----------------------------
// GET (signed in) -> { early: boolean, developer: boolean }
//   early:     one of the first EARLY_LIMIT accounts ever created (by sign-up time)
//   developer: the account's email is in DEVELOPER_EMAILS (comma-separated, set on the server
//              — e.g. on Render > Environment), so the list never ships to the browser.
// Needs SUPABASE_SERVICE_ROLE_KEY (same key as /api/publish and analytics) to read sign-up times.

const SB_URL = process.env.NEXT_PUBLIC_SUPABASE_URL;
const SB_ANON = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const EARLY_LIMIT = Number(process.env.EARLY_USER_LIMIT) || 100;
const DEVELOPERS = new Set(String(process.env.DEVELOPER_EMAILS || "").split(",").map((e) => e.trim().toLowerCase()).filter(Boolean));

const authClient = SB_URL && SB_ANON ? createClient(SB_URL, SB_ANON, { auth: { persistSession: false, autoRefreshToken: false } }) : null;
const admin = SB_URL && SERVICE_KEY ? createClient(SB_URL, SERVICE_KEY, { auth: { persistSession: false, autoRefreshToken: false } }) : null;

// The first EARLY_LIMIT accounts never change once there are that many, so they're cached.
let earlyIds: Set<string> | null = null;
let earlyAt = 0;
async function firstAccounts(): Promise<Set<string> | null> {
  if (!admin) return null;
  if (earlyIds && (earlyIds.size >= EARLY_LIMIT || Date.now() - earlyAt < 10 * 60 * 1000)) return earlyIds;
  const all: { id: string; created_at: string }[] = [];
  for (let page = 1; page <= 50; page++) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 1000 });
    if (error) return earlyIds;
    const users = data?.users || [];
    users.forEach((u) => all.push({ id: u.id, created_at: u.created_at }));
    if (users.length < 1000) break;
  }
  all.sort((a, b) => a.created_at.localeCompare(b.created_at));
  earlyIds = new Set(all.slice(0, EARLY_LIMIT).map((u) => u.id));
  earlyAt = Date.now();
  return earlyIds;
}

export async function GET(req: NextRequest) {
  const h = req.headers.get("authorization") || "";
  const token = h.toLowerCase().startsWith("bearer ") ? h.slice(7).trim() : "";
  if (!token || !authClient) return NextResponse.json({ early: false, developer: false }, { status: 401 });
  const { data, error } = await authClient.auth.getUser(token).catch(() => ({ data: null, error: true }));
  const user = !error && data?.user ? data.user : null;
  if (!user) return NextResponse.json({ early: false, developer: false }, { status: 401 });
  const developer = !!user.email && DEVELOPERS.has(user.email.toLowerCase());
  const ids = await firstAccounts();
  return NextResponse.json({ early: !!ids && ids.has(user.id), developer }, { headers: { "Cache-Control": "no-store" } });
}
