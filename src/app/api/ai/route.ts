import { NextRequest, NextResponse } from "next/server";

// Server-side proxy to the Google Gemini API (free tier). The browser still speaks
// the Anthropic Messages shape it always has — model, max_tokens, system, messages,
// and { content: [{ text }] } back — so nothing in FMinusAI.jsx had to change. This
// file translates that shape to Gemini and back. The API key never reaches the browser.
//
// flash-lite answers in well under a second and spends no reasoning tokens, which
// keeps the tutor snappy and stretches the free-tier quota much further than the
// thinking models. Override without a code change by setting GEMINI_MODEL.
const MODEL = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";
// Only used for real image generation (the Tutor's diagram feature) — a distinct model from the
// one above, since not every Gemini model can return image data. If Google renames or retires
// this one, override it here without touching the client.
const IMAGE_MODEL = process.env.GEMINI_IMAGE_MODEL || "gemini-2.5-flash-image";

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

export async function POST(req: NextRequest) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return NextResponse.json(
      { error: { message: "Server is missing GEMINI_API_KEY" } },
      { status: 500 }
    );
  }

  let body;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: { message: "Invalid JSON body" } }, { status: 400 });
  }

  // Real image generation (the Tutor's diagram feature) — a separate, simpler request shape
  // than the chat path below, since it's a single text-in prompt with image data out.
  if (body?.image === true) {
    const prompt = String(body?.prompt || "").slice(0, 2000);
    if (!prompt) return NextResponse.json({ error: { message: "Missing prompt" } }, { status: 400 });

    let imgResp: Response;
    try {
      imgResp = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${IMAGE_MODEL}:generateContent`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
          body: JSON.stringify({
            contents: [{ role: "user", parts: [{ text: prompt }] }],
            generationConfig: { responseModalities: ["TEXT", "IMAGE"] },
          }),
        }
      );
    } catch {
      return NextResponse.json({ error: { message: "Couldn't reach the AI service." } }, { status: 502 });
    }

    const imgData = await imgResp.json();
    if (!imgResp.ok) {
      const message = imgData?.error?.message || "The AI service returned an error.";
      return NextResponse.json({ error: { message } }, { status: imgResp.status });
    }
    const parts = imgData?.candidates?.[0]?.content?.parts || [];
    const imagePart = parts.find((p: { inlineData?: { data?: string } }) => p.inlineData?.data);
    if (!imagePart?.inlineData) {
      return NextResponse.json({ error: { message: "The model didn't return an image." } }, { status: 502 });
    }
    return NextResponse.json({ image: { mimeType: imagePart.inlineData.mimeType || "image/png", data: imagePart.inlineData.data } });
  }

  const messages = Array.isArray(body?.messages) ? body.messages : [];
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
    resp = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
        body: JSON.stringify(payload),
      }
    );
  } catch {
    return NextResponse.json(
      { error: { message: "Couldn't reach the AI service." } },
      { status: 502 }
    );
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
