import { NextResponse } from "next/server";

// Which commit is live — a quick way to tell whether a deploy landed.
export const dynamic = "force-dynamic";
export function GET() {
  return NextResponse.json({ commit: process.env.NEXT_PUBLIC_BUILD_COMMIT || (process.env.RENDER_GIT_COMMIT || process.env.VERCEL_GIT_COMMIT_SHA || "").slice(0, 7) || "unknown" });
}
