import { NextRequest, NextResponse } from "next/server";

// Server-side proxy to the Anthropic Messages API. The client sends a body already
// shaped like the Messages API request (model, max_tokens, system, messages) — we
// just swap in a real model id and attach the server-held API key before forwarding,
// so the key never reaches the browser.
const MODEL = "claude-sonnet-5";

export async function POST(req: NextRequest) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    return NextResponse.json(
      { error: "Server is missing ANTHROPIC_API_KEY" },
      { status: 500 }
    );
  }

  const body = await req.json();

  const resp = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({ ...body, model: MODEL }),
  });

  const data = await resp.json();
  return NextResponse.json(data, { status: resp.status });
}
