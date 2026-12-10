import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";

// ---- Delete account ---------------------------------------------------------------------------
// POST (signed in) { action: "delete" } -> { ok }
// Permanently removes the signed-in student's account and everything tied to it: their saved
// app data (profiles), uploaded Resource Bin files (Storage), analytics events, anything they
// shared to Explore or posted in Forums, and finally the login itself. Needs the server's
// service_role key (a student can't delete an auth user with the browser key). The app asks for
// the account password and a typed confirmation before it ever calls this.

const SB_URL = process.env.NEXT_PUBLIC_SUPABASE_URL;
const SB_ANON = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

const authClient = SB_URL && SB_ANON ? createClient(SB_URL, SB_ANON, { auth: { persistSession: false, autoRefreshToken: false } }) : null;
const admin = SB_URL && SERVICE_KEY ? createClient(SB_URL, SERVICE_KEY, { auth: { persistSession: false, autoRefreshToken: false } }) : null;

const fail = (reason: string, status = 200) => NextResponse.json({ ok: false, reason }, { status });

export async function POST(req: NextRequest) {
  const h = req.headers.get("authorization") || "";
  const token = h.toLowerCase().startsWith("bearer ") ? h.slice(7).trim() : "";
  if (!token || !authClient) return fail("Please sign in first.", 401);
  const { data: u, error: uErr } = await authClient.auth.getUser(token).catch(() => ({ data: null, error: true }));
  const user = !uErr && u?.user ? u.user : null;
  if (!user) return fail("Please sign in first.", 401);
  if (!admin) return fail("Deleting accounts isn't set up on the server yet. Email fminusstudy@gmail.com and we'll delete it for you.", 503);

  const body = await req.json().catch(() => ({}));
  if (body?.action !== "delete") return fail("Bad request.", 400);
  const id = user.id;

  // Uploaded files live under bin-files/<user id>/… — remove every one (paged, nested folders too).
  try {
    const walk = async (prefix: string): Promise<string[]> => {
      const out: string[] = [];
      for (let offset = 0; ; offset += 100) {
        const { data } = await admin.storage.from("bin-files").list(prefix, { limit: 100, offset });
        if (!data || !data.length) break;
        for (const f of data) {
          const path = `${prefix}/${f.name}`;
          if (f.id) out.push(path); else out.push(...(await walk(path)));
        }
        if (data.length < 100) break;
      }
      return out;
    };
    const files = await walk(id);
    for (let i = 0; i < files.length; i += 100) await admin.storage.from("bin-files").remove(files.slice(i, i + 100));
  } catch { /* no bucket / nothing uploaded */ }

  // Tables that point at the user. Each is optional (some projects haven't run every .sql file).
  for (const [table, col] of [["events", "user_id"], ["forum_posts", "owner"], ["public_items", "owner"], ["profiles", "id"]] as const) {
    try { await admin.from(table).delete().eq(col, id); } catch { /* table missing */ }
  }

  const { error } = await admin.auth.admin.deleteUser(id);
  if (error) return fail("Couldn't delete the account right now — try again in a minute.", 500);
  return NextResponse.json({ ok: true });
}
