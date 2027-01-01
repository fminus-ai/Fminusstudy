import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";

// Serverless hosts (Vercel) stop a request after a time limit; the voice (TTS) calls can take up
// to 2 minutes, so allow up to 5. Ignored on an always-on server like Render.
export const maxDuration = 300;

// ---- Auth gate ------------------------------------------------------------
// /api/ai spends a real, rate-limited Gemini quota, so it must not be an open endpoint anyone
// can script. We require a valid Supabase session token (the client attaches it as a Bearer
// header). Enforcement is OPT-IN via AI_REQUIRE_AUTH=true: the token is always parsed and used
// for rate-limiting, but requests are only *rejected* for missing/invalid auth once the flag is
// set — so turning the gate on is a deliberate env change, verified against a live token first,
// rather than something that can silently lock every user out of the tutor on deploy.
// Now ON by default (every AI call in the app already sends the token); AI_REQUIRE_AUTH=false is
// the emergency off switch. Without it anyone could script this route as a free Gemini proxy.
const REQUIRE_AUTH = process.env.AI_REQUIRE_AUTH !== "false";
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
// Image generation (the Tutor's diagram/picture feature) runs through Pollinations.ai's public
// FLUX endpoint instead of Gemini: Gemini's image model has ZERO free-tier quota (400s with
// "limit: 0" unless the Google Cloud project has billing enabled), and every account-gated
// alternative tried here (SiliconFlow, Together AI) turned out to need a signup or a card too.
// Pollinations needs neither — it's a plain unauthenticated GET. POLLINATIONS_API_KEY is
// entirely optional (raises the per-IP rate limit if set — see https://enter.pollinations.ai);
// the feature works with zero configuration either way.

type AnthropicBlock =
  | { type: "text"; text: string }
  | { type: "image"; source: { type: string; media_type: string; data: string } }
  // Same shape as "image", used for audio/video (lecture recordings and clips) so the wire
  // format stays self-documenting. Gemini itself doesn't care — both map to inlineData below,
  // and it reads the actual modality off media_type, not our block's type name.
  | { type: "media"; source: { type: string; media_type: string; data: string } };

type GeminiPart = { text: string } | { inlineData: { mimeType: string; data: string } };

// Roughly Gemini's own inline (base64-in-request) cap. Applied server-side too, not just
// client-side, so a request can't get here some other way and hang until it hits Gemini's own
// rejection — this fails fast with a message that actually explains what's wrong.
const MAX_INLINE_MEDIA_BYTES = 20 * 1024 * 1024;

// Anthropic content — either a bare string or a list of typed blocks — to Gemini parts.
function toParts(content: string | AnthropicBlock[]): GeminiPart[] {
  if (typeof content === "string") return [{ text: content }];
  if (!Array.isArray(content)) return [];
  return content.flatMap((block): GeminiPart[] => {
    if (block.type === "text") return [{ text: block.text }];
    if ((block.type === "image" || block.type === "media") && block.source?.data) {
      return [{ inlineData: { mimeType: block.source.media_type, data: block.source.data } }];
    }
    return [];
  });
}

function oversizedMediaBlock(content: string | AnthropicBlock[]): boolean {
  if (!Array.isArray(content)) return false;
  return content.some(
    (b) => (b.type === "image" || b.type === "media") && b.source?.data && b.source.data.length > MAX_INLINE_MEDIA_BYTES
  );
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

// Gemini's own 503 ("high demand") and 429 (rate limit) errors explicitly describe themselves
// as temporary spikes — a short, bounded retry resolves most of them on its own instead of
// surfacing a failure to the student for something that would very likely have worked a second
// later. Never retries a genuine error (bad request, bad key, content policy) — only these two
// specific transient statuses.
async function fetchWithRetry(url: string, payload: unknown, apiKey: string, timeoutMs: number): Promise<Response> {
  let lastResp: Response | null = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 1000 * attempt));
    const resp = await fetchWithTimeout(url, payload, apiKey, timeoutMs);
    if (resp.ok || (resp.status !== 503 && resp.status !== 429 && resp.status !== 500)) return resp;
    lastResp = resp;
  }
  return lastResp as Response;
}

// A plain timed GET — Pollinations' image endpoint takes the prompt in the URL and returns
// the image bytes directly, no POST body and no auth header required.
async function fetchBinaryWithTimeout(url: string, timeoutMs: number): Promise<Response> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

// ---- Real photo search (as opposed to /:image=true above, which generates AI art) --------
// A generated image can be flatly wrong for a factual subject (a mislabeled diagram, an
// invented-looking "photo" of a real historical figure) — this finds an actual real photo
// instead, from two free, keyless sources:
//   1. Wikipedia — best for a specific, named real-world subject (a person, place, species,
//      historical event): resolve the query to a real article via opensearch, then pull that
//      article's own lead image via the REST summary endpoint. A real photo tied to a real
//      encyclopedia entry is far more likely to be accurate than a generic keyword match.
//   2. Openverse — a search engine over openly-licensed photos (Flickr, museums, etc.) from
//      many sources; the fallback for anything Wikipedia doesn't have an article on.
type FoundImage = { url: string; attribution: string; sourceUrl: string | null };

async function findWikipediaImage(query: string, timeoutMs: number): Promise<FoundImage | null> {
  const searchResp = await fetchBinaryWithTimeout(
    `https://en.wikipedia.org/w/api.php?action=opensearch&search=${encodeURIComponent(query)}&limit=1&namespace=0&format=json`,
    timeoutMs
  );
  if (!searchResp.ok) return null;
  const searchData = await searchResp.json();
  const title = searchData?.[1]?.[0];
  if (!title) return null;

  const summaryResp = await fetchBinaryWithTimeout(
    `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title)}`,
    timeoutMs
  );
  if (!summaryResp.ok) return null;
  const summary = await summaryResp.json();
  const imgUrl = summary?.originalimage?.source || summary?.thumbnail?.source;
  if (!imgUrl) return null;
  return {
    url: imgUrl,
    attribution: `${summary.title} — Wikipedia`,
    sourceUrl: summary?.content_urls?.desktop?.page || null,
  };
}

async function findOpenverseImage(query: string, timeoutMs: number): Promise<FoundImage | null> {
  const resp = await fetchBinaryWithTimeout(
    `https://api.openverse.org/v1/images/?q=${encodeURIComponent(query)}&page_size=1`,
    timeoutMs
  );
  if (!resp.ok) return null;
  const data = await resp.json();
  const hit = data?.results?.[0];
  if (!hit?.url) return null;
  return {
    url: hit.url,
    attribution: `Photo${hit.creator ? ` by ${hit.creator}` : ""} — ${(hit.license || "CC").toUpperCase()} via Openverse`,
    sourceUrl: hit.foreign_landing_url || null,
  };
}

// ---- Read a saved link's actual page content (Resource Bin) --------------------------------
// A link resource has no bytes of its own — generating flashcards/notes from one used to mean
// generating from just its URL/title, or the student had to open the tab and paste the text in
// themselves. This reads the real page server-side (a plain browser fetch() to an arbitrary
// cross-origin URL is blocked by CORS anyway) and turns its HTML into plain readable text.
const URL_FETCH_TIMEOUT_MS = Number(process.env.AI_URLFETCH_TIMEOUT_MS) || 20000;
const MAX_URL_TEXT_CHARS = 500_000; // whole pages, even long ones — still bounded by MAX_TEXT_CHARS overall

// Only a plain "paste a public article link" fetch, not a hardened general-purpose proxy: this
// rejects a URL that spells out an obviously-internal address directly, but does NOT resolve
// DNS to catch a hostname that merely resolves to one — a fuller SSRF defense would need that
// lookup. Good enough for what this feature actually does; not a substitute for a real egress
// allowlist if this endpoint's scope ever grows beyond "fetch one article a student pasted."
// Private/internal address ranges (IPv4 + IPv6) a fetched page must never resolve to.
function isPrivateIp(ip: string): boolean {
  const v = ip.toLowerCase().replace(/^::ffff:/, "");
  const m = v.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 198 && (b === 18 || b === 19)) || a >= 224;
  }
  return v === "::" || v === "::1" || /^f[cd]/.test(v) || /^fe[89ab]/.test(v);
}

// Resolves the hostname and rejects it if ANY address is internal — catches names that merely
// point at a private IP, and odd IP spellings (decimal, hex, IPv6) that the string check misses.
async function resolvesPublic(raw: string): Promise<boolean> {
  if (!isFetchableUrl(raw)) return false;
  const host = new URL(raw).hostname.replace(/^\[|\]$/g, "");
  try {
    const { lookup } = await import("node:dns/promises");
    const addrs = await lookup(host, { all: true });
    return addrs.length > 0 && addrs.every((a) => !isPrivateIp(a.address));
  } catch {
    return false;
  }
}

function isFetchableUrl(raw: string): boolean {
  let u: URL;
  try { u = new URL(raw); } catch { return false; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return false;
  const host = u.hostname.toLowerCase();
  if (host === "localhost" || host === "0.0.0.0" || host === "::1" || host.endsWith(".local")) return false;
  const ip = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ip) {
    const [a, b] = ip.slice(1, 3).map(Number);
    if (a === 127 || a === 10 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return false;
  }
  return true;
}

// Regex-based HTML-to-text — no DOM/parser dependency, matching how this app already extracts
// text elsewhere (see extractPptxText's comment in FMinusAI.jsx). Prefers a semantic <article>/
// <main> container when the page has one (cuts most nav/header/footer boilerplate at the root
// for a well-marked-up page like a news article); strips nav/header/footer explicitly either way
// as a second pass for pages that don't use those containers.
function htmlToReadableText(html: string): string {
  const container = html.match(/<article[\s\S]*?>[\s\S]*?<\/article>/i)?.[0]
    || html.match(/<main[\s\S]*?>[\s\S]*?<\/main>/i)?.[0]
    || html;
  return container
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<nav[\s\S]*?<\/nav>/gi, " ")
    .replace(/<header[\s\S]*?<\/header>/gi, " ")
    .replace(/<footer[\s\S]*?<\/footer>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|h[1-6]|tr|blockquote)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&").replace(/&lt;/gi, "<").replace(/&gt;/gi, ">").replace(/&quot;/gi, '"').replace(/&#0?39;/gi, "'")
    .replace(/[ \t]+/g, " ")
    .replace(/\n[ \t]*/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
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

// ---- Text-to-speech ----
// Gemini's TTS models: one voice for "read my note", or two voices for a podcast conversation
// (lines written as "Alex: ..." / "Sam: ..."). Tried in order, so a retired preview model name
// just falls through to the next one. GEMINI_TTS_MODEL overrides the first choice.
const TTS_MODELS = [process.env.GEMINI_TTS_MODEL, "gemini-2.5-flash-preview-tts", "gemini-2.5-flash-tts", "gemini-2.5-pro-preview-tts"].filter(Boolean) as string[];
const TTS_TIMEOUT_MS = Number(process.env.AI_TTS_TIMEOUT_MS) || 120000;
const TTS_MAX_CHARS = 4000;
const TTS_VOICES = new Set(["Kore", "Puck", "Charon", "Aoede", "Fenrir", "Leda", "Orus", "Zephyr", "Sulafat", "Achird", "Callirrhoe", "Autonoe", "Enceladus", "Iapetus", "Umbriel", "Algieba", "Despina", "Erinome", "Algenib", "Rasalgethi", "Laomedeia", "Achernar", "Alnilam", "Schedar", "Gacrux", "Pulcherrima", "Zubenelgenubi", "Vindemiatrix", "Sadachbia", "Sadaltager"]);

async function ttsResponse(body: { text?: unknown; speakers?: unknown; voice?: unknown }, apiKey: string) {
  const text = String(body.text || "").trim().slice(0, TTS_MAX_CHARS);
  if (!text) return NextResponse.json({ error: { message: "Nothing to read." } }, { status: 400 });
  const pick = (v: unknown, d: string) => (typeof v === "string" && TTS_VOICES.has(v) ? v : d);
  const speakers = Array.isArray(body.speakers)
    ? (body.speakers as { name?: unknown; voice?: unknown }[]).slice(0, 2)
        .map((sp, i) => ({ name: String(sp?.name || "").replace(/[^A-Za-z]/g, "").slice(0, 20), voice: pick(sp?.voice, i === 0 ? "Kore" : "Puck") }))
        .filter((sp) => sp.name)
    : [];
  const multi = speakers.length === 2;
  const speechConfig = multi
    ? { multiSpeakerVoiceConfig: { speakerVoiceConfigs: speakers.map((sp) => ({ speaker: sp.name, voiceConfig: { prebuiltVoiceConfig: { voiceName: sp.voice } } })) } }
    : { voiceConfig: { prebuiltVoiceConfig: { voiceName: pick(body.voice, "Kore") } } };
  // Keep the style note SHORT and in Google's documented "Say …:" / "TTS the following
  // conversation …:" shape — a longer instruction gets read out loud as if it were part of the text.
  const prompt = multi
    ? `TTS the following conversation between ${speakers[0].name} and ${speakers[1].name}, relaxed and conversational:\n${text}`
    : `Say in a relaxed, natural, conversational tone:\n${text}`;
  const payload = { contents: [{ parts: [{ text: prompt }] }], generationConfig: { responseModalities: ["AUDIO"], speechConfig } };

  let lastStatus = 502, lastMessage = "Couldn't make the audio.";
  for (const model of TTS_MODELS) {
    let resp: Response;
    try {
      resp = await fetchWithRetry(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, payload, apiKey, TTS_TIMEOUT_MS);
    } catch (e) {
      return upstreamFailure(e);
    }
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      lastStatus = resp.status;
      lastMessage = data?.error?.message || lastMessage;
      if (resp.status === 404 || resp.status === 400) continue; // unknown/retired model — try the next one
      if (resp.status === 429) continue; // this model's free allowance is used up — each voice model has its own
      return NextResponse.json({ error: { message: lastMessage } }, { status: resp.status });
    }
    const part = (data?.candidates?.[0]?.content?.parts || []).find((p: { inlineData?: { data?: string } }) => p?.inlineData?.data);
    if (!part) { lastMessage = "The voice model returned no audio."; continue; }
    const rate = Number(/rate=(\d+)/.exec(part.inlineData.mimeType || "")?.[1]) || 24000;
    const bytes = Buffer.from(part.inlineData.data, "base64");
    return new Response(new Uint8Array(bytes), { headers: { "Content-Type": "application/octet-stream", "X-Sample-Rate": String(rate), "Cache-Control": "no-store" } });
  }
  return NextResponse.json({ error: { message: lastMessage } }, { status: lastStatus });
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
  // separate, keyless upstream (Pollinations, not Gemini) — see the comment above MODEL.
  if (body?.image === true) {
    const prompt = String(body?.prompt || "").slice(0, 2000);
    if (!prompt) return NextResponse.json({ error: { message: "Missing prompt" } }, { status: 400 });

    // enhance=true asks Pollinations to run the prompt through its own LLM pass first, expanding
    // a short/plain description into the kind of rich, specific prompt a diffusion model actually
    // needs for a coherent, detailed result — the single biggest lever available here for output
    // quality without adding a paid/keyed provider. nofeed keeps a student's generated image out
    // of Pollinations' public gallery.
    const params = new URLSearchParams({ width: "1024", height: "1024", model: "flux", nologo: "true", enhance: "true", nofeed: "true" });
    if (process.env.POLLINATIONS_API_KEY) params.set("key", process.env.POLLINATIONS_API_KEY);
    const imageUrl = `https://image.pollinations.ai/prompt/${encodeURIComponent(prompt)}?${params.toString()}`;

    let imgResp: Response;
    try {
      imgResp = await fetchBinaryWithTimeout(imageUrl, IMAGE_REQUEST_TIMEOUT_MS);
    } catch (e) {
      return upstreamFailure(e);
    }
    const mimeType = imgResp.headers.get("content-type") || "";
    // A non-2xx, or a 2xx that isn't actually an image (a rate-limit page can come back as
    // plain text/HTML with a 200), both mean no usable image came back.
    if (!imgResp.ok || !mimeType.startsWith("image/")) {
      let detail = "";
      try { detail = (await imgResp.text()).slice(0, 300); } catch {}
      return NextResponse.json(
        { error: { message: detail || "The AI service returned an error." } },
        { status: imgResp.ok ? 502 : imgResp.status }
      );
    }
    const bytes = Buffer.from(await imgResp.arrayBuffer());
    return NextResponse.json({ image: { mimeType, data: bytes.toString("base64") } });
  }

  // Real photo search (Wikipedia, then Openverse) — see the comment above findWikipediaImage.
  if (body?.findImage === true) {
    const query = String(body?.query || "").slice(0, 200);
    if (!query) return NextResponse.json({ error: { message: "Missing query" } }, { status: 400 });
    try {
      const wiki = await findWikipediaImage(query, IMAGE_REQUEST_TIMEOUT_MS);
      if (wiki) return NextResponse.json({ image: wiki });
    } catch {}
    try {
      const ov = await findOpenverseImage(query, IMAGE_REQUEST_TIMEOUT_MS);
      if (ov) return NextResponse.json({ image: ov });
    } catch {}
    return NextResponse.json(
      { error: { message: "Couldn't find a real photo for that — try describing the subject differently." } },
      { status: 404 }
    );
  }

  // Read a saved link's real page content — see the comment above isFetchableUrl.
  if (body?.fetchUrl === true) {
    const rawUrl = String(body?.url || "").slice(0, 2000);
    if (!rawUrl || !isFetchableUrl(rawUrl)) {
      return NextResponse.json({ error: { message: "That link can't be read." } }, { status: 400 });
    }
    let resp: Response;
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), URL_FETCH_TIMEOUT_MS);
      try {
        // Redirects are followed by hand (max 5) so every hop gets the same internal-address
        // check — an automatic follow would let a public page bounce the server to a private one.
        let target = rawUrl;
        for (let hop = 0; ; hop++) {
          if (!(await resolvesPublic(target))) {
            return NextResponse.json({ error: { message: "That link can't be read." } }, { status: 400 });
          }
          resp = await fetch(target, {
            signal: ctrl.signal,
            redirect: "manual",
            // Plenty of sites (Newsela included) serve a bare/blocked response to a request with
            // no User-Agent at all — a plain, real-browser-looking one avoids that without
            // pretending to be any specific browser/version.
            headers: { "User-Agent": "Mozilla/5.0 (compatible; FMinusAI/1.0)" },
          });
          const loc = resp.status >= 300 && resp.status < 400 ? resp.headers.get("location") : null;
          if (!loc) break;
          if (hop >= 5) return NextResponse.json({ error: { message: "That link redirects too many times." } }, { status: 400 });
          target = new URL(loc, target).toString();
        }
      } finally {
        clearTimeout(timer);
      }
    } catch (e) {
      return upstreamFailure(e);
    }
    if (!resp.ok) {
      return NextResponse.json({ error: { message: `Couldn't load that page (status ${resp.status}).` } }, { status: 502 });
    }
    const contentType = resp.headers.get("content-type") || "";
    if (!contentType.includes("html") && !contentType.includes("text/plain")) {
      return NextResponse.json({ error: { message: "That link isn't a readable web page." } }, { status: 415 });
    }
    const html = (await resp.text()).slice(0, 2_000_000);
    const title = (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || "").replace(/\s+/g, " ").trim();
    const text = htmlToReadableText(html).slice(0, MAX_URL_TEXT_CHARS);
    if (text.length < 40) {
      return NextResponse.json({ error: { message: "Couldn't find readable text on that page." } }, { status: 422 });
    }
    return NextResponse.json({ title, text });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return NextResponse.json(
      { error: { message: "Server is missing GEMINI_API_KEY" } },
      { status: 500 }
    );
  }

  // Text-to-speech (Notes' Listen / Podcast download). Returns raw 16-bit mono PCM bytes; the
  // client stitches the chunks together into one downloadable .wav.
  if (body?.tts === true) return ttsResponse(body, apiKey);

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
  if (messages.some((m: { content?: string | AnthropicBlock[] }) => oversizedMediaBlock(m?.content ?? []))) {
    return NextResponse.json(
      { error: { message: "That file is too large for the AI to read in one go. Trim it and try again." } },
      { status: 413 }
    );
  }

  const payload: Record<string, unknown> = {
    contents: messages.map((m: { role: string; content: string | AnthropicBlock[] }) => ({
      // Gemini calls the assistant "model"; everything else maps straight across.
      role: m.role === "assistant" ? "model" : "user",
      parts: toParts(m.content),
    })),
    // Lower than Gemini's default (1.0) — this endpoint leans on the model reliably emitting
    // exact-format action tags (<create_event>, <edit_event>, <navigate>, etc.), and a high
    // temperature was letting it occasionally narrate an action in prose without the tag that
    // actually performs it.
    // Minimal thinking: replies start right away instead of the model reasoning first. If a
    // model doesn't accept this setting, the request is retried once without it (below).
    generationConfig: { maxOutputTokens: body?.max_tokens ?? 1000, temperature: 0.4, thinkingConfig: { thinkingLevel: "minimal" } },
  };
  if (body?.system) payload.systemInstruction = { parts: [{ text: String(body.system) }] };

  // Gemini's vision path measurably runs slower and less predictably than plain text — a
  // request carrying an image/media block has been observed taking anywhere from ~1s to
  // 30+s for the exact same small file, independent of payload size (this isn't about how
  // big the image is; Google's own vision latency is just far less consistent than text).
  // The shared 30s timeout was killing calls that would have gone on to succeed with a little
  // more patience, surfacing as a flat "timed out" to a student mid-study-session even though
  // nothing was actually wrong with their file. Same longer allowance image generation already
  // gets below, for the same reason.
  const hasMedia = messages.some((m: { content?: string | AnthropicBlock[] }) =>
    Array.isArray(m?.content) && m.content.some((b) => b.type === "image" || b.type === "media")
  );

  // Big jobs (notes from a long PDF, a whole document rewrite) legitimately take minutes: the
  // time allowed grows with how much the request may write, up to just under this route's own
  // 300s limit. A short Tutor reply keeps the quick timeout so a stuck call still fails fast.
  const outTokens = Number(body?.max_tokens) || 1000;
  const callTimeout = Math.min(280000, Math.max(hasMedia ? IMAGE_REQUEST_TIMEOUT_MS : REQUEST_TIMEOUT_MS, 20000 + outTokens * 8 + (hasMedia ? 30000 : 0)));
  let resp: Response;
  try {
    resp = await fetchWithRetry(
      `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`,
      payload,
      apiKey,
      callTimeout
    );
  } catch (e) {
    return upstreamFailure(e);
  }

  let data = await resp.json();

  if (!resp.ok && resp.status === 400 && /thinking/i.test(String(data?.error?.message || ""))) {
    delete (payload.generationConfig as Record<string, unknown>).thinkingConfig;
    try {
      resp = await fetchWithRetry(
        `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`,
        payload,
        apiKey,
        callTimeout
      );
    } catch (e) {
      return upstreamFailure(e);
    }
    data = await resp.json();
  }

  if (!resp.ok) {
    // Surface Gemini's own message (rate limits, bad key) rather than a bare status.
    const message = data?.error?.message || "The AI service returned an error.";
    return NextResponse.json({ error: { message } }, { status: resp.status });
  }

  // Gemini splits a reply across parts; the client expects one text block.
  const candidate = data?.candidates?.[0];
  const text = (candidate?.content?.parts || [])
    .map((p: { text?: string }) => p.text || "")
    .join("");
  // "MAX_TOKENS" means Gemini stopped because it hit the length cap, not because it was actually
  // done — the client uses this to know when a reply was cut off mid-task (e.g. only 5 of 30
  // questions answered) and needs a follow-up call to finish the rest, rather than silently
  // showing a truncated answer as if it were complete.
  // A content-safety stop can happen two different ways: `candidate.finishReason` (most common —
  // RECITATION on "quote this back to me verbatim" is the one students actually hit) when
  // generation started and then got cut off, or `promptFeedback.blockReason` when the PROMPT
  // itself was rejected before generating anything at all, in which case there's no candidate
  // and finishReason would otherwise come back null — indistinguishable, to the client, from any
  // other empty reply. Folding blockReason into the same field the client already checks means
  // one check on the client covers both.
  const finishReason = candidate?.finishReason || data?.promptFeedback?.blockReason || null;

  return NextResponse.json({ content: [{ type: "text", text }], finishReason });
}
