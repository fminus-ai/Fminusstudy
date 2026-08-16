import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";

// ---- Auth gate ------------------------------------------------------------
// /api/ai spends a real, rate-limited Gemini quota, so it must not be an open endpoint anyone
// can script. We require a valid Supabase session token (the client attaches it as a Bearer
// header). Enforcement is OPT-IN via AI_REQUIRE_AUTH=true: the token is always parsed and used
// for rate-limiting, but requests are only *rejected* for missing/invalid auth once the flag is
// set — so turning the gate on is a deliberate env change, verified against a live token first,
// rather than something that can silently lock every user out of the tutor on deploy.
const REQUIRE_AUTH = process.env.AI_REQUIRE_AUTH === "true";
const SB_URL = process.env.NEXT_PUBLIC_SUPABASE_URL;
const SB_ANON = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
// Server-side client used only to validate tokens (no session persistence). The anon key is
// already public and safe here — it can validate a token but grants no elevated access.
const authClient =
  SB_URL && SB_ANON
    ? createClient(SB_URL, SB_ANON, { auth: { persistSession: false, autoRefreshToken: false } })
    : null;

// A study session fires AI calls in bursts (Learn grades every typed answer, quizzes explain each
// miss). Validating the same token against Supabase on every one of those would add a network
// round-trip per call, so accepted tokens are cached briefly. TTL is short so a signed-out /
// revoked token stops working within a minute.
const TOKEN_TTL_MS = 60_000;
const tokenCache = new Map<string, { id: string; at: number }>();

async function authedUserId(req: NextRequest): Promise<string | null> {
  const header = req.headers.get("authorization") || "";
  const token = header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : "";
  if (!token || !authClient) return null;

  const now = Date.now();
  const cached = tokenCache.get(token);
  if (cached && now - cached.at < TOKEN_TTL_MS) return cached.id;

  try {
    const { data, error } = await authClient.auth.getUser(token);
    if (error || !data?.user) return null;
    tokenCache.set(token, { id: data.user.id, at: now });
    if (tokenCache.size > 5000) {
      for (const [k, v] of tokenCache) if (now - v.at >= TOKEN_TTL_MS) tokenCache.delete(k);
    }
    return data.user.id;
  } catch {
    return null;
  }
}

// Server-side proxy to the Google Gemini API (free tier). The browser still speaks
// the Anthropic Messages shape it always has — model, max_tokens, system, messages,
// and { content: [{ text }] } back — so nothing in FMinusAI.jsx had to change. This
// file translates that shape to Gemini and back. The API key never reaches the browser.
//
// flash-lite answers in well under a second and spends no reasoning tokens, which
// keeps the tutor snappy and stretches the free-tier quota much further than the
// thinking models. Override without a code change by setting GEMINI_MODEL.
const MODEL = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";
// Image generation (the Tutor's diagram/picture feature) runs through SiliconFlow instead of
// Gemini: Gemini's image-capable model has ZERO free-tier quota (it 400s with "limit: 0" on
// every request unless the Google Cloud project has billing enabled), while SiliconFlow hosts
// FLUX.1-schnell on a real free tier (starter credit, no card required). Override the model
// here without touching the client.
const SILICONFLOW_IMAGE_MODEL = process.env.SILICONFLOW_IMAGE_MODEL || "black-forest-labs/FLUX.1-schnell";

type AnthropicBlock =
  | { type: "text"; text: string }
  | { type: "image"; source: { type: string; media_type: string; data: string } };

type GeminiPart = { text: string } | { inlineData: { mimeType: string; data: string } };

// Anthropic content — either a bare string or a list of typed blocks — to Gemini parts.
function toParts(content: string | AnthropicBlock[]): GeminiPart[] {
  if (typeof content === "string") return [{ text: content }];
  if (!Array.isArray(content)) return [];
  return content.flatMap((block): GeminiPart[] => {
    if (block.type === "text") return [{ text: block.text }];
    if (block.type === "image" && block.source?.data) {
      return [{ inlineData: { mimeType: block.source.media_type, data: block.source.data } }];
    }
    return [];
  });
}

// ---- Hardening knobs (all overridable via env, no redeploy of logic needed) ----
// Abort a Gemini call that hangs instead of leaving the user's tutor spinning forever.
const REQUEST_TIMEOUT_MS = Number(process.env.AI_TIMEOUT_MS) || 30000;
// Image generation routinely takes longer than a text turn (it's the slower model call in this
// app), so it gets its own, longer allowance instead of sharing the 30s text timeout — that
// shared cap was aborting real-but-slow image generations, which surfaced to the student as a
// generic "couldn't generate that image" with no way to tell it apart from an actual API error.
const IMAGE_REQUEST_TIMEOUT_MS = Number(process.env.AI_IMAGE_TIMEOUT_MS) || 55000;
// Per-IP fixed window — a safety valve against a scripted loop draining the free-tier quota,
// NOT a usage throttle. It must sit well above what the UI can drive: Learn grades every typed
// answer with its own call, quizzes explain each miss, the tutor streams, and generation +
// fact-check fire in bursts — a busy study session legitimately does a few calls per second.
// 90/min was below that and was rejecting real users mid-session (generation included), so this
// is set high enough a human never reaches it through the app while a runaway script still does.
const RATE_LIMIT = Number(process.env.AI_RATE_LIMIT) || 300;
const RATE_WINDOW_MS = Number(process.env.AI_RATE_WINDOW_MS) || 60000;
// Caps that only trip on genuine abuse, not real usage. Text only — base64 image blocks in the
// vision/diagram path are legitimately large and left uncounted. Generous so a big PDF's extracted
// text (which fact-check re-sends alongside the draft) never trips it.
const MAX_MESSAGES = 500;
const MAX_TEXT_CHARS = 2_000_000;

const hits = new Map<string, number[]>();
function rateLimited(ip: string): boolean {
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter((t) => now - t < RATE_WINDOW_MS);
  if (recent.length >= RATE_LIMIT) {
    hits.set(ip, recent);
    return true;
  }
  recent.push(now);
  hits.set(ip, recent);
  // Opportunistic cleanup so the map can't grow unbounded from one-off IPs.
  if (hits.size > 5000) {
    for (const [k, v] of hits) {
      if (v.every((t) => now - t >= RATE_WINDOW_MS)) hits.delete(k);
    }
  }
  return false;
}

function clientIp(req: NextRequest): string {
  const xff = req.headers.get("x-forwarded-for");
  return (
    (xff ? xff.split(",")[0].trim() : "") ||
    req.headers.get("x-real-ip") ||
    "unknown"
  );
}

// fetch() with an AbortController timeout. Throws a DOMException named "AbortError"
// on timeout, which callers distinguish from a network failure to return 504 vs 502.
async function fetchWithTimeout(url: string, payload: unknown, apiKey: string, timeoutMs = REQUEST_TIMEOUT_MS): Promise<Response> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
      body: JSON.stringify(payload),
      signal: ctrl.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

// Same AbortController-timeout shape as fetchWithTimeout above, but for SiliconFlow: a Bearer
// token instead of Gemini's x-goog-api-key header.
async function fetchSiliconFlow(url: string, payload: unknown, apiKey: string, timeoutMs: number): Promise<Response> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": `Bearer ${apiKey}` },
      body: JSON.stringify(payload),
      signal: ctrl.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

// A plain timed GET — used to download the generated image's bytes (see the image branch
// below: SiliconFlow returns a URL, not inline data).
async function fetchBinaryWithTimeout(url: string, timeoutMs: number): Promise<Response> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

function upstreamFailure(e: unknown): NextResponse {
  if (e instanceof Error && e.name === "AbortError") {
    return NextResponse.json(
      { error: { message: "The AI service timed out. Please try again." } },
      { status: 504 }
    );
  }
  return NextResponse.json(
    { error: { message: "Couldn't reach the AI service." } },
    { status: 502 }
  );
}

export async function POST(req: NextRequest) {
  const userId = await authedUserId(req);
  if (REQUIRE_AUTH && !userId) {
    return NextResponse.json(
      { error: { message: "Please sign in to use the AI features." } },
      { status: 401 }
    );
  }

  // Rate-limit per signed-in user when we have one — that ties abuse to an account we can act on,
  // and stops many users behind one NAT'd IP from starving each other. Fall back to IP otherwise.
  if (rateLimited(userId || clientIp(req))) {
    return NextResponse.json(
      { error: { message: "Too many requests — slow down and try again in a moment." } },
      { status: 429 }
    );
  }

  let body;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: { message: "Invalid JSON body" } }, { status: 400 });
  }

  // Real image generation (the Tutor's diagram/picture feature) — a separate, simpler request
  // shape than the chat path below (a single text-in prompt, image data out), and a completely
  // separate upstream (SiliconFlow, not Gemini) — see the SILICONFLOW_IMAGE_MODEL comment above.
  if (body?.image === true) {
    const sfKey = process.env.SILICONFLOW_API_KEY;
    if (!sfKey) {
      return NextResponse.json(
        { error: { message: "Server is missing SILICONFLOW_API_KEY" } },
        { status: 500 }
      );
    }
    const prompt = String(body?.prompt || "").slice(0, 2000);
    if (!prompt) return NextResponse.json({ error: { message: "Missing prompt" } }, { status: 400 });

    let imgResp: Response;
    try {
      imgResp = await fetchSiliconFlow(
        "https://api.siliconflow.cn/v1/images/generations",
        { model: SILICONFLOW_IMAGE_MODEL, prompt, image_size: "1024x1024", batch_size: 1 },
        sfKey,
        IMAGE_REQUEST_TIMEOUT_MS
      );
    } catch (e) {
      return upstreamFailure(e);
    }

    const imgData = await imgResp.json();
    if (!imgResp.ok) {
      // SiliconFlow's error bodies aren't consistently shaped — sometimes a bare JSON string
      // (e.g. "Invalid token"), sometimes an object — so check both instead of assuming one.
      const message =
        (typeof imgData === "string" ? imgData : null) ||
        imgData?.error?.message ||
        (typeof imgData?.error === "string" ? imgData.error : null) ||
        imgData?.message ||
        "The AI service returned an error.";
      return NextResponse.json({ error: { message } }, { status: imgResp.status });
    }
    const imageUrl = imgData?.images?.[0]?.url;
    if (!imageUrl) {
      return NextResponse.json({ error: { message: "The model didn't return an image." } }, { status: 502 });
    }

    // SiliconFlow's URL expires in about an hour, but the app persists chat history (generated
    // images included) indefinitely — so fetch the bytes now and hand the client a permanent
    // base64 payload, same { image: { mimeType, data } } shape it already expected.
    let fileResp: Response;
    try {
      fileResp = await fetchBinaryWithTimeout(imageUrl, IMAGE_REQUEST_TIMEOUT_MS);
    } catch (e) {
      return upstreamFailure(e);
    }
    if (!fileResp.ok) {
      return NextResponse.json({ error: { message: "Couldn't download the generated image." } }, { status: 502 });
    }
    const mimeType = fileResp.headers.get("content-type") || "image/png";
    const bytes = Buffer.from(await fileResp.arrayBuffer());
    return NextResponse.json({ image: { mimeType, data: bytes.toString("base64") } });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return NextResponse.json(
      { error: { message: "Server is missing GEMINI_API_KEY" } },
      { status: 500 }
    );
  }

  const messages = Array.isArray(body?.messages) ? body.messages : [];
  if (messages.length > MAX_MESSAGES) {
    return NextResponse.json(
      { error: { message: "Conversation is too long. Start a new chat." } },
      { status: 413 }
    );
  }
  const textChars = messages.reduce((n: number, m: { content?: string | AnthropicBlock[] }) => {
    if (typeof m?.content === "string") return n + m.content.length;
    if (Array.isArray(m?.content)) {
      return n + m.content.reduce((s, b) => s + (b?.type === "text" ? (b.text?.length || 0) : 0), 0);
    }
    return n;
  }, 0);
  if (textChars > MAX_TEXT_CHARS) {
    return NextResponse.json(
      { error: { message: "Request is too large." } },
      { status: 413 }
    );
  }

  const payload: Record<string, unknown> = {
    contents: messages.map((m: { role: string; content: string | AnthropicBlock[] }) => ({
      // Gemini calls the assistant "model"; everything else maps straight across.
      role: m.role === "assistant" ? "model" : "user",
      parts: toParts(m.content),
    })),
    generationConfig: { maxOutputTokens: body?.max_tokens ?? 1000 },
  };
  if (body?.system) payload.systemInstruction = { parts: [{ text: String(body.system) }] };

  let resp: Response;
  try {
    resp = await fetchWithTimeout(
      `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`,
      payload,
      apiKey
    );
  } catch (e) {
    return upstreamFailure(e);
  }

  const data = await resp.json();

  if (!resp.ok) {
    // Surface Gemini's own message (rate limits, bad key) rather than a bare status.
    const message = data?.error?.message || "The AI service returned an error.";
    return NextResponse.json({ error: { message } }, { status: resp.status });
  }

  // Gemini splits a reply across parts; the client expects one text block.
  const text = (data?.candidates?.[0]?.content?.parts || [])
    .map((p: { text?: string }) => p.text || "")
    .join("");

  return NextResponse.json({ content: [{ type: "text", text }] });
}
