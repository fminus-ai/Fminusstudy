"use client";

import { useState, useEffect, useRef, useCallback, useMemo, useContext, createContext, Fragment, useDeferredValue } from "react";
import { createPortal } from "react-dom";
import * as XLSX from "xlsx";
import * as mammothNS from "mammoth";
import DOMPurify from "dompurify";
import katex from "katex";
import { supabase } from "@/lib/supabase";
import { CONTACT_EMAIL, GITHUB_URL } from "@/app/site";

// pdfjs-dist touches browser-only globals (DOMMatrix, etc.) as soon as its module body runs,
// which breaks Next.js's server-side prerender of this page even though this file is a client
// component — so it's loaded lazily, on demand, only once a PDF actually needs annotating.
let pdfjsPromise = null;
function loadPdfjs() {
  if (!pdfjsPromise) {
    pdfjsPromise = import("pdfjs-dist").then(mod => {
      mod.GlobalWorkerOptions.workerSrc = new URL("pdfjs-dist/build/pdf.worker.min.mjs", import.meta.url).toString();
      return mod;
    });
  }
  return pdfjsPromise;
}

// A date string in the browser's own LOCAL calendar day — deliberately NOT
// `d.toISOString().split("T")[0]`, which converts to UTC first. For anyone not at UTC+0 that
// silently shifts by a day at certain times: in the evening for a negative offset (most of the
// Americas — "today" becomes "tomorrow"), in the early morning for a positive one (most of Asia/
// Australia — "today" becomes "yesterday"). getFullYear/getMonth/getDate are always local, so
// this is what "today" (or any other date) actually means for whoever's using the app right now
// — used everywhere the app needs a plain YYYY-MM-DD for "today," not just in the Calendar.
function localDateStr(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

// Where AI requests go. In the Next.js app this should point at a backend proxy
// route (e.g. /api/ai) that holds the Anthropic API key server-side.
// NEVER put an Anthropic API key in front-end code.
const AI_ENDPOINT = "/api/ai";

// Headers for every AI request. Attaches the caller's Supabase access token so the /api/ai
// proxy can verify a real signed-in user before spending the (paid, rate-limited) Gemini quota
// — the whole app already sits behind auth, so a session token is always available here.
// getSession() reads from local storage, so this adds no network round-trip.
async function aiHeaders() {
  const h = { "Content-Type": "application/json" };
  try {
    const { data } = await supabase.auth.getSession();
    const token = data?.session?.access_token;
    if (token) h.Authorization = `Bearer ${token}`;
  } catch { /* no session — the proxy will reject it */ }
  return h;
}

// ============================================================
// USAGE ANALYTICS
// ============================================================
// A per-page-load id (not per-account) so a study session's length can be computed later as
// (last event timestamp - first event timestamp) grouped by this id, without needing an
// explicit "session end" event a closed tab or dropped connection could just never send.
// sessionStorage (not localStorage) so it's genuinely per-tab and regenerates on every real
// app open, matching what "one session" actually means for a duration measurement.
let analyticsSessionId = null;
function getAnalyticsSessionId() {
  if (analyticsSessionId) return analyticsSessionId;
  try {
    analyticsSessionId = sessionStorage.getItem("fminus:sid");
    if (!analyticsSessionId) {
      analyticsSessionId = "sid" + Date.now().toString(36) + Math.random().toString(36).slice(2);
      sessionStorage.setItem("fminus:sid", analyticsSessionId);
    }
  } catch {
    analyticsSessionId = "sid" + Date.now().toString(36) + Math.random().toString(36).slice(2);
  }
  return analyticsSessionId;
}

// Fire-and-forget usage tracking — insert-only (see supabase/events.sql: no user can read this
// table back through the public anon key, only the server-side /api/analytics route can, via
// the service_role key, and only in aggregate). Never throws or blocks the UI: a missing table
// (before that SQL's been run), being offline, or any other failure here must never surface to
// the student — analytics failing silently beats analytics breaking the app. `context` is the
// handful of app-wide settings active right now (theme, dark/light, minimal mode) bundled onto
// every row so a question like "does theme affect study performance" is a plain GROUP BY on
// that column later, no join against a separate settings-history table required.
async function track(eventName, metadata, context) {
  try {
    const { data } = await supabase.auth.getSession();
    await supabase.from("events").insert({
      user_id: data?.session?.user?.id || null,
      session_id: getAnalyticsSessionId(),
      event_name: eventName,
      metadata: metadata || {},
      context: context || {},
    });
  } catch { /* analytics must never break the app */ }
}

// Appended to every prompt that generates flashcards/quizzes/notes FROM a real source (an
// uploaded file, image, or the student's own notes) — never to free-form "build me a deck on
// this topic" prompts, which have no source to be unfaithful to. One canonical wording reused
// everywhere rather than several hand-tweaked variants, so it's actually uniform.
const NO_HALLUCINATION_RULE = "Follow the source material EXACTLY. Do not add, invent, infer, or supplement with any fact, example, context, or detail that isn't explicitly present in what was given — even if it's commonly known, even if it seems obviously true, even to fill in what feels like an incomplete detail. Zero tolerance for going beyond exactly what's provided. If the material doesn't cover something, leave it out entirely rather than filling the gap.";

// Same reasoning as NO_HALLUCINATION_RULE — one canonical wording appended wherever generated
// text might contain math, so a formula in a flashcard/quiz/note renders as real typeset
// symbols (the app has a KaTeX renderer for exactly this) instead of a confusing plain-text
// approximation like "x^2" or "sqrt(9)".
const MATH_LATEX_RULE = "Any math should be written as real LaTeX so it renders as properly typeset symbols: wrap inline math in single dollar signs like $x^2$, and a standalone equation in double dollar signs like $$\\frac{a}{b} = c$$ (keep the whole $$...$$ on one line). Use real commands: \\frac{}{}, \\sqrt{}, ^{} for exponents, _{} for subscripts, \\times or \\cdot for multiplication, \\pi and other greek letters by name, \\leq \\geq \\neq \\pm. Never use \\( \\) or \\[ \\], and never use $ for currency.";

// Tolerant JSON parse for model replies. They're asked for pure JSON but often aren't: fenced in
// ```json, prefixed with "Here's your deck:", or trailing a stray line. Strip the obvious wrappers
// and try a straight parse; if that fails, fall back to the first balanced {…} or […] span in the
// text (scanning with string/escape awareness so a brace inside a value doesn't fool it). Throws
// only when there's genuinely no JSON to find, so the existing try/catch around every call site
// still fires on true garbage — this just makes them succeed on messy-but-valid replies.
function parseAiJson(raw) {
  const text = String(raw || "").replace(/```json|```/g, "").trim();
  try { return JSON.parse(text); } catch { /* fall through to salvage */ }
  const start = text.search(/[[{]/);
  if (start !== -1) {
    const open = text[start], close = open === "{" ? "}" : "]";
    let depth = 0, inStr = false, esc = false;
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === "\\") esc = true;
        else if (ch === '"') inStr = false;
      } else if (ch === '"') inStr = true;
      else if (ch === open) depth++;
      else if (ch === close && --depth === 0) {
        return JSON.parse(text.slice(start, i + 1)); // may throw — caller's catch handles it
      }
    }
  }
  throw new SyntaxError("No valid JSON found in AI response");
}

// Second-pass audit, run every time something is generated FROM real source material: hands the
// AI its own draft back next to the ORIGINAL source and has it strip anything not actually
// grounded there. The first generation call can still slip in a plausible-sounding detail even
// with NO_HALLUCINATION_RULE in the prompt — this catches it before the student ever sees it,
// rather than trusting one pass. `source` is { text } for real text, { image, mediaType } for a
// base64 image, { media, mediaType, kind: "audio"|"video" } for a lecture recording, or
// { blocks } — a ready-made array of Anthropic-style content blocks (text/image/media mixed) —
// when the material came from more than one file merged together. Falls back to the original
// draft (never blocks) if the check itself fails.
async function factCheckAgainstSource(draftItems, source) {
  if (!Array.isArray(draftItems) || !draftItems.length) return draftItems;
  const system = "You are a strict fact-checker. You'll see the ORIGINAL source material and a DRAFT JSON array of study items generated from it. Check each item one by one: keep it ONLY if its content is explicitly present in the source — not commonly true, not a reasonable guess, not something usually associated with the topic. Return ONLY the corrected JSON array, same shape and field names as the draft, with any item that isn't actually grounded in the source removed entirely. Don't rewrite items that pass — return them exactly as given, unchanged. If every item is grounded, return the draft unchanged.";
  const draftJson = JSON.stringify(draftItems);
  try {
    let raw;
    if (source.blocks) {
      const resp = await fetch(AI_ENDPOINT, {
        method: "POST", headers: await aiHeaders(),
        body: JSON.stringify({
          model: "claude-sonnet-4-6", max_tokens: 2500, system,
          messages: [{ role: "user", content: [...source.blocks, { type: "text", text: "The material above is the ORIGINAL source.\n\nDRAFT:\n" + draftJson }] }],
        }),
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data?.error?.message || "fact-check failed");
      raw = data.content?.[0]?.text || "";
    } else if (source.image || source.media) {
      const isMedia = !!source.media;
      const label = isMedia ? (source.kind === "video" ? "video" : "audio recording") : "image";
      const resp = await fetch(AI_ENDPOINT, {
        method: "POST", headers: await aiHeaders(),
        body: JSON.stringify({
          model: "claude-sonnet-4-6", max_tokens: 2500, system,
          messages: [{ role: "user", content: [
            { type: isMedia ? "media" : "image", source: { type: "base64", media_type: source.mediaType, data: source.image || source.media } },
            { type: "text", text: `The attached ${label} is the ORIGINAL source.\n\nDRAFT:\n` + draftJson },
          ] }],
        }),
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data?.error?.message || "fact-check failed");
      raw = data.content?.[0]?.text || "";
    } else {
      raw = await callAI(system, `ORIGINAL SOURCE:\n${source.text}\n\nDRAFT:\n${draftJson}`, 2500);
    }
    const checked = parseAiJson(raw);
    return Array.isArray(checked) && checked.length ? checked : draftItems;
  } catch {
    return draftItems;
  }
}

// Same idea as factCheckAgainstSource, for prose study notes instead of a JSON item array.
async function factCheckNotesAgainstSource(notesText, source) {
  if (!notesText) return notesText;
  const system = "You are a strict fact-checker. You'll see the ORIGINAL source material and DRAFT study notes generated from it. Rewrite the notes, keeping the exact same formatting (## and ### headings with any emoji, • bullets, {{bold}}/{{italic}} tags, tables), but remove any statement, detail, or example that isn't explicitly present in the source — not commonly true, not a reasonable inference, not filling an incomplete detail. Return ONLY the corrected notes text, nothing else. If everything is already grounded, return the notes unchanged.";
  try {
    let raw;
    if (source.blocks) {
      const resp = await fetch(AI_ENDPOINT, {
        method: "POST", headers: await aiHeaders(),
        body: JSON.stringify({
          model: "claude-sonnet-4-6", max_tokens: 1600, system,
          messages: [{ role: "user", content: [...source.blocks, { type: "text", text: "The material above is the ORIGINAL source.\n\nDRAFT NOTES:\n" + notesText }] }],
        }),
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data?.error?.message || "fact-check failed");
      raw = data.content?.[0]?.text || "";
    } else if (source.image || source.media) {
      const isMedia = !!source.media;
      const label = isMedia ? (source.kind === "video" ? "video" : "audio recording") : "image";
      const resp = await fetch(AI_ENDPOINT, {
        method: "POST", headers: await aiHeaders(),
        body: JSON.stringify({
          model: "claude-sonnet-4-6", max_tokens: 1600, system,
          messages: [{ role: "user", content: [
            { type: isMedia ? "media" : "image", source: { type: "base64", media_type: source.mediaType, data: source.image || source.media } },
            { type: "text", text: `The attached ${label} is the ORIGINAL source.\n\nDRAFT NOTES:\n` + notesText },
          ] }],
        }),
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data?.error?.message || "fact-check failed");
      raw = data.content?.[0]?.text || "";
    } else {
      raw = await callAI(system, `ORIGINAL SOURCE:\n${source.text}\n\nDRAFT NOTES:\n${notesText}`, 1600);
    }
    return raw.trim() || notesText;
  } catch {
    return notesText;
  }
}

// A second pass over a just-generated draft, purely for STRUCTURE — the fact-check pass above
// already guards content accuracy, but a model asked to "write good notes" in one shot still
// drifts toward one long flat bullet dump under a single heading often enough that it needs an
// actual second look, not just a stronger first-pass prompt. This is that second look: it can
// reorganize, add sub-headings, split an overstuffed list, or bold a key term, but it operates
// on the notes text alone (no facts to add or remove) so it can never introduce new content.
async function reviewNotesStructure(notesText) {
  if (!notesText) return notesText;
  const system = "You are a strict study-notes editor doing a final structure pass. You'll be given a draft set of study notes. Your job is to fix how it's ORGANIZED AND PRESENTED — you may split, relabel, and re-nest what's there (including turning one dense bullet into a sub-heading plus several labeled bullets), but you may never introduce a fact, term, date, name, or example that isn't already present in the draft, and never drop one that is.\n\nRewrite so it reads like clean, sectioned course notes (the kind of notes on Studocu or a well-kept Notion page) — never one long flat list of same-kind bullets under a single heading:\n- Every \"## \" heading should be prefixed with one fitting emoji if it isn't already (e.g. \"## 📅 Assessment Information\").\n- If a \"## \" section (or a long run of bullets with no heading at all) is really a set of several distinct NAMED items — themes, categories, groups, vocabulary terms, eras — and they're all sitting in one shared bullet list instead of each getting its own sub-heading, split it: give each named item its own \"### \" sub-heading (its real name), and turn what was one dense bullet about it into several short bullets underneath that each lead with a bolded label before the colon — {{bold}}Definition:{{/bold}}, {{bold}}Example:{{/bold}}, or whatever labels the content actually breaks into. Every fact from the original bullet must still be present, just re-labeled and split apart — don't shorten or drop any of it.\n- If more than roughly 8 \"• \" bullets sit under one \"## \" with no sub-structure and they're NOT a set of named items (just a long list of related facts), still split it into \"### \" sub-headings that group the related bullets together, instead of leaving it as one undivided list.\n- If the whole thing is just one \"## \" heading (or none at all) followed by a long bullet dump, break it into multiple topical \"## \" sections first, then apply the two rules above within each.\n- Bold ({{bold}}...{{/bold}}) a key term the first time it's defined, if it isn't already.\n- Keep the one-line overview at the very top (no heading) and the final \"## Key Takeaways\" section exactly where they are, if present.\n- If the notes are already well-organized by these standards, return them completely unchanged.\n\nReturn ONLY the corrected notes text, nothing else — no commentary, no markdown fences.";
  try {
    const raw = await callAI(system, notesText, 1600);
    return raw.trim() || notesText;
  } catch {
    return notesText;
  }
}

// Quizlet-style tiered praise for an end-of-session score (0-100), reused across
// Flashcards/Quiz/Learn completion screens so a finished session always feels congratulated,
// not just reported on.
function praiseFor(pct) {
  if (pct >= 100) return "Perfect score! 🎉";
  if (pct >= 85) return "Amazing work! 🌟";
  if (pct >= 70) return "Great job!";
  if (pct >= 50) return "Nice effort — keep going!";
  return "Good start — let's keep practicing!";
}

// ============================================================
// SOUND ENGINE
// ============================================================
const playSound = (type) => {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const now = ctx.currentTime;
    // Paper page-turn: a short burst of filtered noise that sweeps up, like turning a book page.
    if (type === "flip" || type === "pageturn") {
      const dur = 0.3;
      const buffer = ctx.createBuffer(1, Math.floor(ctx.sampleRate * dur), ctx.sampleRate);
      const data = buffer.getChannelData(0);
      for (let i = 0; i < data.length; i++) {
        const p = i / data.length;
        const env = Math.pow(1 - p, 1.4) * (0.55 + 0.45 * Math.sin(p * Math.PI * 7)); // two little swishes
        data[i] = (Math.random() * 2 - 1) * env;
      }
      const src = ctx.createBufferSource(); src.buffer = buffer;
      const bp = ctx.createBiquadFilter(); bp.type = "bandpass"; bp.Q.value = 0.8;
      bp.frequency.setValueAtTime(1600, now); bp.frequency.linearRampToValueAtTime(4200, now + dur);
      const g = ctx.createGain(); g.gain.setValueAtTime(0.22, now); g.gain.exponentialRampToValueAtTime(0.001, now + dur);
      src.connect(bp); bp.connect(g); g.connect(ctx.destination);
      src.start(now); src.stop(now + dur);
      setTimeout(() => { try { ctx.close(); } catch (e) {} }, 1200);
      return;
    }
    // Each sound is a short sequence of notes: f=freq, t=start offset, d=duration, w=waveform, v=volume
    const S = {
      click:    [{ f: 660, t: 0, d: 0.06, w: "sine", v: 0.12 }],
      nav:      [{ f: 480, t: 0, d: 0.05, w: "triangle", v: 0.10 }, { f: 760, t: 0.05, d: 0.06, w: "triangle", v: 0.09 }],
      tab:      [{ f: 620, t: 0, d: 0.04, w: "square", v: 0.07 }],
      flip:     [{ f: 920, t: 0, d: 0.05, w: "sine", v: 0.10 }, { f: 500, t: 0.045, d: 0.08, w: "sine", v: 0.12 }],
      correct:  [{ f: 659, t: 0, d: 0.10, w: "sine", v: 0.20 }, { f: 988, t: 0.09, d: 0.16, w: "sine", v: 0.20 }],
      wrong:    [{ f: 300, t: 0, d: 0.12, w: "triangle", v: 0.16 }, { f: 196, t: 0.10, d: 0.18, w: "triangle", v: 0.16 }],
      achieve:  [{ f: 523, t: 0, d: 0.10, w: "sine", v: 0.22 }, { f: 659, t: 0.09, d: 0.10, w: "sine", v: 0.22 }, { f: 784, t: 0.18, d: 0.10, w: "sine", v: 0.22 }, { f: 1047, t: 0.27, d: 0.26, w: "sine", v: 0.24 }],
      levelup:  [{ f: 523, t: 0, d: 0.10, w: "square", v: 0.14 }, { f: 784, t: 0.10, d: 0.10, w: "square", v: 0.14 }, { f: 1047, t: 0.20, d: 0.10, w: "square", v: 0.14 }, { f: 1319, t: 0.30, d: 0.30, w: "sine", v: 0.20 }],
      send:     [{ f: 680, t: 0, d: 0.05, w: "sine", v: 0.10 }, { f: 1080, t: 0.05, d: 0.09, w: "sine", v: 0.12 }],
      receive:  [{ f: 900, t: 0, d: 0.06, w: "sine", v: 0.10 }, { f: 620, t: 0.06, d: 0.09, w: "sine", v: 0.10 }],
      save:     [{ f: 880, t: 0, d: 0.08, w: "sine", v: 0.14 }, { f: 1175, t: 0.07, d: 0.12, w: "sine", v: 0.13 }],
      add:      [{ f: 500, t: 0, d: 0.06, w: "triangle", v: 0.12 }, { f: 700, t: 0.05, d: 0.06, w: "triangle", v: 0.12 }, { f: 950, t: 0.10, d: 0.09, w: "triangle", v: 0.12 }],
      trash:    [{ f: 420, t: 0, d: 0.05, w: "square", v: 0.10 }, { f: 180, t: 0.05, d: 0.11, w: "square", v: 0.12 }],
      complete: [{ f: 659, t: 0, d: 0.12, w: "sine", v: 0.20 }, { f: 880, t: 0.11, d: 0.12, w: "sine", v: 0.20 }, { f: 1175, t: 0.22, d: 0.30, w: "sine", v: 0.22 }],
      chime:    [{ f: 1047, t: 0, d: 0.14, w: "sine", v: 0.16 }, { f: 1568, t: 0.12, d: 0.24, w: "sine", v: 0.16 }],
      toggle:   [{ f: 560, t: 0, d: 0.05, w: "square", v: 0.09 }, { f: 840, t: 0.05, d: 0.05, w: "square", v: 0.08 }],
      start:    [{ f: 392, t: 0, d: 0.08, w: "triangle", v: 0.16 }, { f: 587, t: 0.08, d: 0.10, w: "triangle", v: 0.16 }, { f: 784, t: 0.18, d: 0.14, w: "sine", v: 0.18 }],
    };
    const seq = S[type] || S.click;
    seq.forEach(n => {
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.connect(g); g.connect(ctx.destination);
      o.type = n.w;
      o.frequency.setValueAtTime(n.f, now + n.t);
      g.gain.setValueAtTime(0.0001, now + n.t);
      g.gain.exponentialRampToValueAtTime(n.v, now + n.t + 0.008);
      g.gain.exponentialRampToValueAtTime(0.0001, now + n.t + n.d);
      o.start(now + n.t);
      o.stop(now + n.t + n.d + 0.03);
    });
    setTimeout(() => { try { ctx.close(); } catch (e) {} }, 1500);
  } catch (e) {}
};

// ============================================================
// AI HELPER
// ============================================================
// `history` is prior turns as [{role: "user"|"assistant", content}, ...] — omit it for the many
// one-shot callers (flashcard/quiz generation, explanations, ...) that only ever send a single
// message and have no conversation to remember. The chat Tutor is the one caller that passes it,
// so it can actually see what was said earlier instead of treating every turn as a fresh chat.
async function callAI(systemPrompt, userMessage, maxTokens = 1000, history = []) {
  const resp = await fetch(AI_ENDPOINT, {
    method: "POST",
    headers: await aiHeaders(),
    body: JSON.stringify({
      model: "claude-sonnet-4-6",
      max_tokens: maxTokens,
      system: systemPrompt,
      messages: [...history, { role: "user", content: userMessage }],
    }),
  });
  const data = await resp.json();
  // Every caller wraps this in try/catch expecting a real failure to surface as one — without
  // this check, a server error (missing API key, rate limit, bad request) came back as `data
  // = { error: {...} }` with no `content`, so this silently returned "" as if the AI had just
  // replied with nothing, and callers went on to fail confusingly later (JSON.parse on an
  // empty string, or a chat reply of "I'm not sure how to answer that") instead of reporting
  // the real cause.
  if (!resp.ok) throw new Error(data?.error?.message || `AI request failed (${resp.status})`);
  return data.content?.[0]?.text || "";
}

// Like callAI, but for the Tutor's own replies, where a big multi-part ask ("answer all 30
// questions in this file") must never be silently cut off partway through just because one
// reply hit its token cap. Gemini reports finishReason: "MAX_TOKENS" when that happens (as
// opposed to "STOP", a real natural end) — this keeps asking it to continue exactly where it
// left off, feeding the partial reply back in as its own turn, and stitches every piece
// together into one seamless answer. MAX_CONTINUATIONS is a backstop against a runaway loop,
// not an expected ceiling — a normal reply finishes in one turn either way.
const MAX_CONTINUATIONS = 8;
async function callAIUntilDone(systemPrompt, userContent, maxTokens, history = []) {
  let combined = "";
  let turnHistory = history;
  let turnContent = userContent;
  for (let i = 0; i < MAX_CONTINUATIONS; i++) {
    const resp = await fetch(AI_ENDPOINT, {
      method: "POST",
      headers: await aiHeaders(),
      body: JSON.stringify({
        model: "claude-sonnet-4-6",
        max_tokens: maxTokens,
        system: systemPrompt,
        messages: [...turnHistory, { role: "user", content: turnContent }],
      }),
    });
    const data = await resp.json();
    if (!resp.ok) throw new Error(data?.error?.message || `AI request failed (${resp.status})`);
    const text = data.content?.[0]?.text || "";
    combined += text;
    if (data.finishReason !== "MAX_TOKENS" || !text) break;
    turnHistory = [...turnHistory, { role: "user", content: turnContent }, { role: "assistant", content: text }];
    turnContent = "Continue exactly where you left off — do not repeat anything you already wrote, do not restate finished steps or questions, just keep going until the entire original request is fully answered.";
  }
  return combined;
}

// ============================================================
// INITIAL DATA
// ============================================================
const INITIAL_SETS = [
  {
    id: "s1", title: "Biology 101", subject: "Science", folder: "Biology",
    color: "#4ade80", cards: [
      { id: "c1", term: "Mitochondria", def: "Powerhouse of the cell; produces ATP via cellular respiration", confidence: 0 },
      { id: "c2", term: "Photosynthesis", def: "Process by which plants convert sunlight, CO2, and water into glucose and oxygen", confidence: 2 },
      { id: "c3", term: "DNA", def: "Deoxyribonucleic acid; double helix molecule that stores genetic information in the nucleus", confidence: 1 },
      { id: "c4", term: "Cell Membrane", def: "Selectively permeable phospholipid bilayer that controls what enters and exits the cell", confidence: 0 },
      { id: "c5", term: "Homeostasis", def: "The ability of an organism to maintain a stable internal environment despite external changes", confidence: 1 },
    ]
  },
  {
    id: "s2", title: "Algebra 1 Essentials", subject: "Math", folder: "Algebra 1",
    color: "#60a5fa", cards: [
      { id: "c6", term: "Slope Formula", def: "m = (y2 - y1) / (x2 - x1); calculates the steepness and direction of a line between two points", confidence: 2 },
      { id: "c7", term: "Quadratic Formula", def: "x = (-b +/- sqrt(b^2 - 4ac)) / 2a; solves any quadratic equation in the form ax^2 + bx + c = 0", confidence: 0 },
      { id: "c8", term: "Distributive Property", def: "a(b + c) = ab + ac; multiplying a factor across terms inside parentheses", confidence: 2 },
      { id: "c9", term: "System of Equations", def: "Two or more equations sharing the same variables; solved using substitution or elimination to find the intersection point", confidence: 1 },
    ]
  },
  {
    id: "s3", title: "World History", subject: "Social Studies", folder: "World History",
    color: "#f97316", cards: [
      { id: "c10", term: "French Revolution", def: "1789-1799: The overthrow of the French monarchy caused by inequality and debt; led to the rise of Napoleon Bonaparte", confidence: 1 },
      { id: "c11", term: "Industrial Revolution", def: "Late 1700s to 1800s: Shift from hand production to factory manufacturing, powered by steam engines; transformed society from agrarian to industrial", confidence: 2 },
      { id: "c12", term: "Cold War", def: "1947-1991: Ideological conflict between the USA (capitalism/democracy) and the USSR (communism); fought through proxy wars and the nuclear arms race, not direct combat", confidence: 0 },
    ]
  },
];

const PREMADE_LIBRARY = {
  Math: {
    "Algebra 1": [
      { term: "Linear Equation", def: "An equation whose graph is a straight line; written in the form ax + b = c where a, b, c are constants" },
      { term: "FOIL Method", def: "A technique for multiplying two binomials: First, Outer, Inner, Last — for example (a+b)(c+d) = ac + ad + bc + bd" },
      { term: "Slope-Intercept Form", def: "y = mx + b, where m is the slope and b is the y-intercept (where the line crosses the y-axis)" },
      { term: "Slope", def: "The steepness of a line, calculated as rise over run — the change in y divided by the change in x between two points" },
      { term: "Quadratic Equation", def: "A second-degree equation in the form ax^2 + bx + c = 0, whose graph is a parabola" },
      { term: "System of Equations", def: "Two or more equations solved together; the solution is the point where their graphs intersect" },
      { term: "Inequality", def: "A statement that two values are not equal, using symbols like <, >, ≤, or ≥ instead of an equals sign" },
      { term: "Absolute Value", def: "The distance of a number from zero on the number line; always non-negative, written |x|" },
      { term: "Distributive Property", def: "a(b + c) = ab + ac; multiply the outside term by each term inside the parentheses" },
      { term: "Exponent (Power)", def: "Shows repeated multiplication; in x^3 the base x is multiplied by itself 3 times" },
    ],
    "Algebra 2": [
      { term: "Logarithm", def: "The inverse of an exponent; log base b of x equals y means b raised to the y equals x" },
      { term: "Complex Number", def: "A number in the form a + bi, where a is the real part, b is the imaginary part, and i is √-1" },
      { term: "Polynomial", def: "An expression with terms of the form a·x^n added together, where the exponents are non-negative integers" },
      { term: "Quadratic Formula", def: "x = (-b ± √(b^2 - 4ac)) / 2a; solves any quadratic equation ax^2 + bx + c = 0" },
      { term: "Discriminant", def: "The part b^2 - 4ac of the quadratic formula; its sign tells how many real solutions an equation has" },
      { term: "Exponential Function", def: "A function of the form f(x) = a·b^x where the variable is in the exponent; models growth or decay" },
      { term: "Rational Expression", def: "A fraction whose numerator and denominator are both polynomials" },
      { term: "Function Composition", def: "Applying one function to the result of another, written (f ∘ g)(x) = f(g(x))" },
      { term: "Domain and Range", def: "The domain is the set of allowed inputs (x-values); the range is the set of possible outputs (y-values)" },
      { term: "Factoring", def: "Rewriting an expression as a product of simpler factors, such as x^2 - 9 = (x + 3)(x - 3)" },
    ],
    "Geometry": [
      { term: "Pythagorean Theorem", def: "In a right triangle, a^2 + b^2 = c^2, where c is the hypotenuse (the side opposite the right angle)" },
      { term: "Area of a Circle", def: "A = πr^2, where r is the radius; the space enclosed within a circle" },
      { term: "Circumference", def: "The distance around a circle; C = 2πr or C = πd, where d is the diameter" },
      { term: "Congruent Triangles", def: "Triangles identical in shape and size; proven by SSS, SAS, ASA, AAS, or HL" },
      { term: "Similar Triangles", def: "Triangles with the same shape but not necessarily the same size; matching angles are equal and sides are proportional" },
      { term: "Area of a Triangle", def: "A = ½ · base · height; half the product of the base and the perpendicular height" },
      { term: "Perimeter", def: "The total distance around the outside of a two-dimensional shape, found by adding all side lengths" },
      { term: "Volume of a Cylinder", def: "V = πr^2·h; the base area times the height" },
      { term: "Complementary Angles", def: "Two angles whose measures add up to 90°" },
      { term: "Supplementary Angles", def: "Two angles whose measures add up to 180°" },
    ],
    "Statistics": [
      { term: "Mean", def: "The average of a data set; add all values together and divide by how many there are" },
      { term: "Median", def: "The middle value when the data is ordered; with two middle values, take their average" },
      { term: "Mode", def: "The value that appears most often in a data set; a set can have more than one mode or none" },
      { term: "Range", def: "The difference between the largest and smallest values in a data set" },
      { term: "Standard Deviation", def: "A measure of how spread out values are from the mean; low means clustered, high means spread out" },
      { term: "Probability", def: "A number from 0 to 1 describing how likely an event is; favorable outcomes divided by total outcomes" },
      { term: "Outlier", def: "A data point that is much higher or lower than the rest, which can skew the mean" },
      { term: "Normal Distribution", def: "A symmetric, bell-shaped curve where most values cluster near the mean" },
      { term: "Correlation", def: "A measure of how strongly two variables move together; positive, negative, or none" },
      { term: "Sample vs Population", def: "A population is the whole group studied; a sample is a smaller subset used to make estimates about it" },
    ],
    "Pre-Calculus": [
      { term: "Function", def: "A relation that assigns exactly one output to each input; often written f(x)" },
      { term: "Unit Circle", def: "A circle of radius 1 centered at the origin, used to define sine, cosine, and tangent for any angle" },
      { term: "Asymptote", def: "A line a curve approaches but never touches as it heads toward infinity" },
      { term: "Radian", def: "An angle measure based on the radius; 2π radians equal 360°" },
      { term: "Sine", def: "In a right triangle, the ratio of the opposite side to the hypotenuse (SOH)" },
      { term: "Cosine", def: "In a right triangle, the ratio of the adjacent side to the hypotenuse (CAH)" },
      { term: "Tangent", def: "In a right triangle, the ratio of the opposite side to the adjacent side (TOA)" },
      { term: "Inverse Function", def: "A function that undoes another; if f(a) = b, then f-inverse(b) = a" },
      { term: "Limit", def: "The value a function approaches as its input gets closer and closer to some number" },
      { term: "Vector", def: "A quantity with both magnitude and direction, often drawn as an arrow" },
    ],
    "1st Grade Math": [
      { term: "Addition", def: "Combining two or more numbers to find a total, e.g. 2 + 3 = 5" },
      { term: "Subtraction", def: "Taking one number away from another to find the difference, e.g. 5 - 2 = 3" },
      { term: "Number Line", def: "A straight line with numbers placed in order, used to compare, add, or subtract" },
      { term: "Greater Than / Less Than", def: "Symbols (> and <) that compare two numbers to show which is bigger or smaller" },
      { term: "Shapes", def: "Basic 2D figures like circle, square, triangle, and rectangle, identified by their sides and corners" },
      { term: "Counting to 100", def: "Saying or writing numbers in order from 1 up to 100" },
      { term: "Tally Marks", def: "A way to count using single lines, with every fifth mark drawn across the first four" },
    ],
    "2nd Grade Math": [
      { term: "Place Value", def: "The value of a digit based on its position in a number, like ones, tens, and hundreds" },
      { term: "Skip Counting", def: "Counting forward by a number other than 1, such as by 2s, 5s, or 10s" },
      { term: "Regrouping", def: "Renaming a group of ten ones as one ten (or vice versa) when adding or subtracting" },
      { term: "Even and Odd Numbers", def: "Even numbers can be split into two equal groups; odd numbers cannot" },
      { term: "Telling Time", def: "Reading a clock to the nearest five minutes using the hour and minute hands" },
      { term: "Arrays", def: "Objects arranged in equal rows and columns, used to show early multiplication" },
      { term: "Measuring Length", def: "Using a ruler to measure how long an object is, in inches or centimeters" },
    ],
    "Pre-Algebra": [
      { term: "Integer", def: "A whole number that can be positive, negative, or zero — no fractions or decimals" },
      { term: "Order of Operations", def: "The rule (PEMDAS) for the order to solve an expression: Parentheses, Exponents, Multiplication/Division, Addition/Subtraction" },
      { term: "Ratio", def: "A comparison of two quantities, often written as a:b or a/b" },
      { term: "Proportion", def: "An equation stating that two ratios are equal, such as a/b = c/d" },
      { term: "Variable", def: "A letter that represents an unknown number in an expression or equation" },
      { term: "Coordinate Plane", def: "A grid formed by a horizontal x-axis and vertical y-axis, used to plot points as (x, y)" },
      { term: "Absolute Value", def: "The distance a number is from zero on the number line, always non-negative" },
    ],
    "AP Calculus": [
      { term: "Limit", def: "The value a function approaches as the input gets arbitrarily close to a point" },
      { term: "Derivative", def: "The instantaneous rate of change of a function; the slope of the tangent line at a point" },
      { term: "Integral", def: "The accumulation of a quantity; geometrically, the area under a curve" },
      { term: "Fundamental Theorem of Calculus", def: "Connects differentiation and integration: the derivative of the integral of a function returns the original function" },
      { term: "Chain Rule", def: "A derivative rule for composite functions: d/dx[f(g(x))] = f'(g(x))·g'(x)" },
      { term: "Related Rates", def: "Using derivatives to find how one quantity's rate of change relates to another's" },
      { term: "Continuity", def: "A function is continuous at a point if the limit there equals the function's value there, with no breaks or jumps" },
    ],
    "Trigonometry": [
      { term: "Pythagorean Identity", def: "sin²(θ) + cos²(θ) = 1, true for every angle θ" },
      { term: "Law of Sines", def: "a/sin(A) = b/sin(B) = c/sin(C); relates a triangle's side lengths to the sines of its opposite angles" },
      { term: "Law of Cosines", def: "c² = a² + b² − 2ab·cos(C); finds a side or angle when the Law of Sines doesn't apply" },
      { term: "Period", def: "The length of one full cycle of a repeating function, like 2π for sine and cosine" },
      { term: "Amplitude", def: "Half the distance between a periodic function's maximum and minimum values" },
      { term: "Coterminal Angles", def: "Angles that share the same terminal side, differing by a multiple of 360° (or 2π radians)" },
      { term: "Reference Angle", def: "The acute angle between the terminal side of an angle and the x-axis, used to find trig values in any quadrant" },
      { term: "Secant, Cosecant, Cotangent", def: "The reciprocals of cosine, sine, and tangent respectively (sec = 1/cos, csc = 1/sin, cot = 1/tan)" },
      { term: "Inverse Trig Function", def: "Given a ratio, returns the angle that produces it — e.g. arcsin, arccos, arctan" },
      { term: "Degrees to Radians", def: "Multiply degrees by π/180 to convert to radians; multiply radians by 180/π to go back" },
    ],
  },
  Science: {
    "Physics": [
      { term: "Newton's 1st Law", def: "An object stays at rest or in motion unless acted on by an outside force (the law of inertia)" },
      { term: "Newton's 2nd Law", def: "Force equals mass times acceleration (F = ma); more force on the same mass means greater acceleration" },
      { term: "Newton's 3rd Law", def: "For every action there is an equal and opposite reaction" },
      { term: "Kinetic Energy", def: "The energy of a moving object; KE = ½·m·v^2; grows with the square of speed" },
      { term: "Potential Energy", def: "Stored energy due to position or state; gravitational PE = m·g·h" },
      { term: "Velocity", def: "Speed in a specific direction; a vector quantity measured in meters per second" },
      { term: "Acceleration", def: "The rate at which velocity changes over time, measured in m/s^2" },
      { term: "Momentum", def: "Mass in motion; p = m·v; conserved in collisions when no outside force acts" },
      { term: "Ohm's Law", def: "Voltage equals current times resistance (V = IR) in an electrical circuit" },
      { term: "Gravity", def: "The attractive force between masses; near Earth's surface it accelerates objects at about 9.8 m/s^2" },
    ],
    "Chemistry": [
      { term: "Atom", def: "The smallest unit of an element; a nucleus of protons and neutrons surrounded by electrons" },
      { term: "Periodic Table", def: "An arrangement of all known elements by increasing atomic number and shared chemical properties" },
      { term: "Isotope", def: "Atoms of the same element with the same protons but a different number of neutrons" },
      { term: "Covalent Bond", def: "A bond formed when two atoms share one or more pairs of electrons" },
      { term: "Ionic Bond", def: "A bond formed when one atom transfers electrons to another, creating oppositely charged ions that attract" },
      { term: "Mole", def: "A counting unit for particles; one mole is about 6.02 × 10^23 particles (Avogadro's number)" },
      { term: "Molarity", def: "A measure of concentration; M = moles of solute divided by liters of solution" },
      { term: "pH", def: "A 0–14 scale of acidity; below 7 is acidic, 7 is neutral, above 7 is basic" },
      { term: "Chemical Reaction", def: "A process in which substances (reactants) are rearranged into new substances (products)" },
      { term: "Catalyst", def: "A substance that speeds up a reaction without being used up in it" },
    ],
    "Biology": [
      { term: "Cell", def: "The basic structural and functional unit of all living things" },
      { term: "Nucleus", def: "The organelle in eukaryotic cells that houses DNA and controls the cell's activities" },
      { term: "DNA", def: "The molecule that carries genetic instructions; a double helix of paired bases (A-T, C-G)" },
      { term: "Natural Selection", def: "Organisms with traits better suited to their environment survive and reproduce more, passing those traits on" },
      { term: "Mitosis", def: "Cell division that produces two identical daughter cells, used for growth and repair" },
      { term: "Photosynthesis", def: "How plants convert sunlight, water, and carbon dioxide into glucose and oxygen" },
      { term: "Enzyme", def: "A protein catalyst that speeds up chemical reactions in living organisms without being consumed" },
      { term: "Osmosis", def: "The movement of water across a membrane from low to high solute concentration" },
      { term: "Ecosystem", def: "A community of living organisms interacting with each other and their physical environment" },
      { term: "Homeostasis", def: "An organism's ability to keep a stable internal environment despite outside changes" },
    ],
    "Astronomy": [
      { term: "Light-Year", def: "The distance light travels in one year, about 9.46 trillion km; used to measure distances between stars" },
      { term: "Solar System", def: "The Sun and everything bound to it by gravity: eight planets, moons, dwarf planets, asteroids, and comets" },
      { term: "Star", def: "A giant ball of hot gas that produces light and heat through nuclear fusion in its core" },
      { term: "Galaxy", def: "A huge system of stars, gas, and dust held together by gravity; the Milky Way is ours" },
      { term: "Black Hole", def: "A region of space where gravity is so strong that not even light can escape" },
      { term: "Supernova", def: "The explosion of a dying massive star, briefly outshining a whole galaxy and scattering elements" },
      { term: "Nebula", def: "A cloud of gas and dust in space, often a birthplace where new stars form" },
      { term: "Comet", def: "An icy body that releases gas and dust, forming a glowing tail when it nears the Sun" },
      { term: "Orbit", def: "The curved path an object takes around a star, planet, or moon due to gravity" },
      { term: "Eclipse", def: "When one celestial body passes into the shadow of another, as in a solar or lunar eclipse" },
    ],
    "AP Biology": [
      { term: "Cellular Respiration", def: "The process cells use to convert glucose and oxygen into ATP, carbon dioxide, and water" },
      { term: "DNA Replication", def: "The process of copying a DNA molecule before cell division" },
      { term: "Natural Selection", def: "The mechanism of evolution where organisms better suited to their environment survive and reproduce more" },
      { term: "Photosynthesis Equation", def: "6CO2 + 6H2O + light energy → C6H12O6 + 6O2" },
      { term: "Meiosis", def: "Cell division that produces four genetically unique haploid gametes for sexual reproduction" },
      { term: "Gene Expression", def: "The process by which information in a gene is used to build a protein, via transcription and translation" },
    ],
    "AP Chemistry": [
      { term: "Stoichiometry", def: "Calculating the quantities of reactants and products in a chemical reaction using mole ratios" },
      { term: "Le Chatelier's Principle", def: "A system at equilibrium shifts to counteract any change imposed on it" },
      { term: "Ideal Gas Law", def: "PV = nRT, relating pressure, volume, moles, and temperature of a gas" },
      { term: "Oxidation-Reduction", def: "A reaction involving the transfer of electrons between substances" },
      { term: "Buffer Solution", def: "A solution that resists changes in pH when small amounts of acid or base are added" },
      { term: "Molar Mass", def: "The mass of one mole of a substance, in grams per mole, found by summing atomic masses" },
    ],
    "Environmental Science": [
      { term: "Ecosystem", def: "A community of organisms interacting with each other and their physical environment" },
      { term: "Biodiversity", def: "The variety of species living in an ecosystem or across the planet" },
      { term: "Greenhouse Effect", def: "Gases like CO2 trap heat in the atmosphere, warming the planet's surface" },
      { term: "Renewable Resource", def: "A resource that naturally replenishes over a short time, like sunlight, wind, or timber" },
      { term: "Nonrenewable Resource", def: "A resource that forms far slower than it's used, like coal, oil, or natural gas" },
      { term: "Carbon Footprint", def: "The total amount of greenhouse gases produced, directly or indirectly, by a person or activity" },
      { term: "Deforestation", def: "The large-scale clearing of forests, reducing habitat and increasing atmospheric carbon" },
      { term: "Food Chain", def: "The sequence of who-eats-whom in an ecosystem, showing how energy passes from one organism to the next" },
      { term: "Pollution", def: "The introduction of harmful substances into the environment, contaminating air, water, or soil" },
      { term: "Sustainability", def: "Meeting present needs without compromising the ability of future generations to meet theirs" },
    ],
    "Anatomy & Physiology": [
      { term: "Homeostasis", def: "The body's ability to maintain stable internal conditions despite outside changes" },
      { term: "Cardiac Cycle", def: "One complete heartbeat — the alternating contraction (systole) and relaxation (diastole) of the heart" },
      { term: "Synapse", def: "The junction between two neurons where an electrical signal becomes a chemical one to cross the gap" },
      { term: "Nephron", def: "The kidney's basic filtering unit; filters blood and forms urine" },
      { term: "Alveoli", def: "Tiny air sacs in the lungs where oxygen and carbon dioxide are exchanged with the blood" },
      { term: "Tendon vs Ligament", def: "A tendon connects muscle to bone; a ligament connects bone to bone" },
      { term: "Antibody", def: "A protein made by the immune system that recognizes and neutralizes a specific antigen" },
      { term: "Hormone", def: "A chemical messenger released into the blood that regulates processes in distant organs" },
      { term: "Peristalsis", def: "Wave-like muscle contractions that push food through the digestive tract" },
      { term: "Reflex Arc", def: "A fast, automatic response to a stimulus that bypasses conscious brain processing" },
    ],
  },
  "Reading & Writing": {
    "Grammar": [
      { term: "Clause", def: "A group of words with a subject and a verb; independent clauses stand alone, dependent clauses cannot" },
      { term: "Thesis Statement", def: "A sentence, usually ending the introduction, that states an essay's main argument" },
      { term: "Active Voice", def: "The subject performs the action — 'The dog chased the ball'" },
      { term: "Passive Voice", def: "The subject receives the action — 'The ball was chased by the dog'" },
      { term: "Noun", def: "A word naming a person, place, thing, or idea" },
      { term: "Verb", def: "A word expressing an action, occurrence, or state of being" },
      { term: "Adjective", def: "A word that describes or modifies a noun, such as 'bright' or 'tall'" },
      { term: "Adverb", def: "A word that modifies a verb, adjective, or another adverb, often ending in -ly" },
      { term: "Preposition", def: "A word showing the relationship of a noun to another word, such as 'in', 'on', or 'under'" },
      { term: "Subject-Verb Agreement", def: "The rule that a verb must match its subject in number — singular with singular, plural with plural" },
    ],
    "Literary Devices": [
      { term: "Metaphor", def: "A direct comparison between two unlike things without 'like' or 'as' — 'Life is a journey'" },
      { term: "Simile", def: "A comparison using 'like' or 'as' — 'brave as a lion'" },
      { term: "Alliteration", def: "Repetition of the same beginning consonant sound in nearby words — 'Peter Piper picked'" },
      { term: "Personification", def: "Giving human traits to non-human things — 'the wind whispered'" },
      { term: "Hyperbole", def: "Deliberate exaggeration for effect — 'I've told you a million times'" },
      { term: "Foreshadowing", def: "Hints early in a story about events to come, building suspense" },
      { term: "Irony", def: "A contrast between what is expected and what actually happens or is meant" },
      { term: "Symbolism", def: "Using an object or image to represent a larger idea — a dove for peace" },
      { term: "Imagery", def: "Descriptive language that appeals to the senses to create a vivid picture" },
      { term: "Onomatopoeia", def: "A word that imitates the sound it describes — 'buzz', 'sizzle', 'bang'" },
    ],
    "SAT Vocabulary #1": [
      { term: "Memoir", def: "A historical account or autobiography written from personal knowledge (synonym: Autobiography)" },
      { term: "Dexterity", def: "Skill in performing tasks, especially with the hands (synonym: Skill)" },
      { term: "Harvest", def: "The process or period of gathering in crops; or to obtain or acquire something, often with effort (synonym: Crop or Gather)" },
      { term: "Degrade", def: "To decline in physical condition; or to humiliate, belittle, or demean someone (synonym: Deteriorate)" },
      { term: "Emerge", def: "To move out of or away from something and become visible (synonym: Arise)" },
      { term: "Divert", def: "To cause someone or something to change course or turn from one direction to another (synonym: Redirect)" },
      { term: "Retrospect", def: "The act of looking back or reflecting on past events, experiences, or situations (synonym: Recollection)" },
      { term: "Forge", def: "To create something strong, enduring, or successful (synonym: Build)" },
      { term: "Inane", def: "Silly; stupid (synonym: Silly)" },
      { term: "Impudent", def: "Not showing due respect for another person; impertinent (synonym: Rude)" },
      { term: "Vulgar", def: "Lacking refinement or good taste; or offensive or inappropriate (synonym: Crude)" },
      { term: "Invigorate", def: "To give strength of energy to (synonym: Energize)" },
      { term: "Malevolent", def: "Having or showing a wish to do evil to others (synonym: Evil)" },
      { term: "Disparage", def: "To regard or represent as being of little worth (synonym: Belittle)" },
      { term: "Impartial", def: "To be fair and just in judgment or decision-making, considering all relevant factors objectively (synonym: Fair)" },
      { term: "Prosaic", def: "Ordinary, lacking imagination or excitement (synonym: Mundane)" },
      { term: "Pilgrimage", def: "A pilgrim's journey (synonym: Journey)" },
      { term: "Ratify", def: "To formally approve or confirm something, usually by a vote or signature (synonym: Approve)" },
      { term: "Elusive", def: "Difficult to find, catch, or achieve (synonym: Evasive)" },
      { term: "Subtle", def: "Delicate, elusive, or not immediately obvious (synonym: Slight)" },
    ],
    "SAT Vocabulary #2": [
      { term: "Candid", def: "Truthful and straightforward; frank (synonym: Honest)" },
      { term: "Diligent", def: "Showing careful, persistent effort in work or duties (synonym: Hardworking)" },
      { term: "Eloquent", def: "Fluent and persuasive in speaking or writing (synonym: Articulate)" },
      { term: "Frivolous", def: "Not having any serious purpose or value; silly (synonym: Trivial)" },
      { term: "Gregarious", def: "Fond of company; sociable (synonym: Outgoing)" },
      { term: "Hinder", def: "To create difficulty for someone's progress or action (synonym: Impede)" },
      { term: "Immutable", def: "Unchanging over time or unable to be changed (synonym: Fixed)" },
      { term: "Lucid", def: "Expressed clearly; easy to understand (synonym: Clear)" },
      { term: "Meticulous", def: "Showing great attention to detail; very careful and precise (synonym: Precise)" },
      { term: "Novice", def: "A person new to and inexperienced in a field or situation (synonym: Beginner)" },
      { term: "Obstinate", def: "Stubbornly refusing to change one's opinion or course of action (synonym: Stubborn)" },
      { term: "Pragmatic", def: "Dealing with things sensibly and realistically (synonym: Practical)" },
      { term: "Quell", def: "To put an end to something, typically by force (synonym: Suppress)" },
      { term: "Resilient", def: "Able to recover quickly from difficulties (synonym: Tough)" },
      { term: "Superfluous", def: "Unnecessary, especially through being more than enough (synonym: Excessive)" },
      { term: "Tedious", def: "Too long, slow, or dull; tiresome or monotonous (synonym: Boring)" },
      { term: "Ubiquitous", def: "Present, appearing, or found everywhere (synonym: Omnipresent)" },
      { term: "Vindicate", def: "To clear someone of blame or suspicion, or to prove something to be right (synonym: Justify)" },
      { term: "Wary", def: "Feeling or showing caution about possible dangers or problems (synonym: Cautious)" },
      { term: "Zealous", def: "Having or showing great energy or enthusiasm for a cause (synonym: Passionate)" },
    ],
  },
  "Social Studies": {
    "US History": [
      { term: "Declaration of Independence", def: "1776 document by Thomas Jefferson declaring the 13 colonies free from British rule" },
      { term: "Constitution", def: "The 1787 document that sets up the US government and its framework of laws" },
      { term: "Bill of Rights", def: "The first 10 amendments to the Constitution, guaranteeing individual freedoms like speech and religion" },
      { term: "Revolutionary War", def: "1775–1783 war in which the American colonies won independence from Britain" },
      { term: "Louisiana Purchase", def: "1803 deal in which the US bought a huge territory from France, doubling its size" },
      { term: "Civil War", def: "1861–1865 war between the Union (North) and Confederacy (South) over slavery and states' rights" },
      { term: "Emancipation Proclamation", def: "Lincoln's 1863 order declaring enslaved people in Confederate states to be free" },
      { term: "Great Depression", def: "A severe worldwide economic downturn in the 1930s that began with the 1929 stock market crash" },
      { term: "New Deal", def: "FDR's 1933–1939 programs providing relief, recovery, and reform during the Great Depression" },
      { term: "Civil Rights Movement", def: "The 1950s–60s struggle to end racial segregation and secure equal rights for Black Americans" },
    ],
    "World History": [
      { term: "Roman Empire", def: "A powerful ancient civilization centered on Rome that dominated the Mediterranean for centuries" },
      { term: "Feudalism", def: "A medieval system where lords granted land to vassals in exchange for military service and loyalty" },
      { term: "Renaissance", def: "A 14th–17th century European revival of art, science, and classical learning" },
      { term: "Enlightenment", def: "An 18th-century movement emphasizing reason, science, and individual rights" },
      { term: "French Revolution", def: "A 1789–1799 uprising that overthrew the French monarchy in the name of liberty and equality" },
      { term: "Industrial Revolution", def: "The 18th–19th century shift to machine manufacturing, factories, and rapid urban growth" },
      { term: "Colonialism", def: "One nation taking political and economic control over another territory, often exploiting its resources" },
      { term: "World War I", def: "1914–1918 global conflict sparked by the assassination of Archduke Franz Ferdinand; known for trench warfare" },
      { term: "World War II", def: "1939–1945 global war between the Allied and Axis powers; the deadliest conflict in history" },
      { term: "Cold War", def: "Decades-long tension after WWII between the US and Soviet Union, without direct large-scale fighting" },
    ],
    "AP US History": [
      { term: "Manifest Destiny", def: "19th-century belief that the US was destined to expand across North America" },
      { term: "Reconstruction", def: "1865–1877 period rebuilding the South and integrating freed slaves after the Civil War" },
      { term: "Progressive Era", def: "Early 1900s period of social activism and political reform against corruption and inequality" },
      { term: "New Deal", def: "FDR's 1933–1939 programs to combat the Great Depression through relief, recovery, and reform" },
      { term: "Containment", def: "US Cold War policy of preventing the spread of communism without direct war with the Soviet Union" },
      { term: "Civil Rights Act of 1964", def: "Landmark law banning discrimination based on race, color, religion, sex, or national origin" },
    ],
    "AP World History": [
      { term: "Silk Road", def: "Ancient trade network connecting China, Central Asia, the Middle East, and Europe" },
      { term: "Columbian Exchange", def: "The widespread transfer of plants, animals, diseases, and culture between the Americas and the Old World after 1492" },
      { term: "Feudalism", def: "A medieval political system where land was exchanged for military service and loyalty" },
      { term: "Mongol Empire", def: "The largest contiguous land empire in history, founded by Genghis Khan in the 13th century" },
      { term: "Imperialism", def: "The policy of extending a country's power through colonization and military force" },
      { term: "Decolonization", def: "The process by which colonies gained independence from European powers, mainly after WWII" },
    ],
    "IB History": [
      { term: "Causes of WWI", def: "Militarism, alliances, imperialism, and nationalism (MAIN), triggered by the assassination of Archduke Franz Ferdinand" },
      { term: "Totalitarianism", def: "A system of government where the state holds total control over public and private life" },
      { term: "Appeasement", def: "The policy of making concessions to an aggressive power to avoid conflict, notably toward Hitler in the 1930s" },
      { term: "United Nations", def: "International organization founded in 1945 to maintain peace and security after WWII" },
      { term: "Cold War Proxy Wars", def: "Conflicts like Korea and Vietnam where the US and USSR supported opposing sides without fighting directly" },
    ],
    "Government & Civics": [
      { term: "Separation of Powers", def: "Dividing government into legislative, executive, and judicial branches so no one branch holds all the power" },
      { term: "Checks and Balances", def: "Each branch of government can limit the powers of the others, keeping any one from becoming too strong" },
      { term: "Federalism", def: "A system that divides power between a national government and state/local governments" },
      { term: "Judicial Review", def: "The power of courts to declare a law or government action unconstitutional" },
      { term: "Due Process", def: "The government must respect all legal rights owed to a person, guaranteed by the 5th and 14th Amendments" },
      { term: "Electoral College", def: "The body of electors, based on state population, that formally elects the US president" },
      { term: "Bicameral Legislature", def: "A lawmaking body split into two chambers — in the US, the House of Representatives and the Senate" },
      { term: "Veto", def: "The power of an executive (like the president) to reject a bill passed by the legislature" },
      { term: "Naturalization", def: "The legal process by which a foreign citizen becomes a citizen of a new country" },
      { term: "Amendment", def: "A formal change or addition to a constitution or law" },
    ],
    "Economics": [
      { term: "Supply and Demand", def: "The relationship where price rises as demand increases (with supply fixed), and falls as supply increases" },
      { term: "Inflation", def: "A general rise in prices over time, reducing how much a unit of currency can buy" },
      { term: "GDP", def: "Gross Domestic Product; the total value of all goods and services produced in a country in a given period" },
      { term: "Opportunity Cost", def: "The value of the next-best alternative given up when making a choice" },
      { term: "Scarcity", def: "The basic economic problem that resources are limited while wants are unlimited" },
      { term: "Monopoly", def: "A market with a single seller controlling the entire supply of a good or service" },
      { term: "Fiscal Policy", def: "Government use of spending and taxation to influence the economy" },
      { term: "Monetary Policy", def: "A central bank's control of the money supply and interest rates to influence the economy" },
      { term: "Recession", def: "A significant decline in economic activity lasting more than a few months" },
      { term: "Free Market", def: "An economy where prices are set by supply and demand with minimal government intervention" },
    ],
  },
  "Health & Fitness": {
    "Human Body": [
      { term: "Cardiovascular System", def: "The heart, blood vessels, and blood; circulates oxygen and nutrients and removes waste" },
      { term: "Respiratory System", def: "The lungs and airways; brings in oxygen and removes carbon dioxide through breathing" },
      { term: "Digestive System", def: "Organs that break down food into nutrients the body can absorb and use for energy" },
      { term: "Nervous System", def: "The brain, spinal cord, and nerves; sends signals that control the body and process the senses" },
      { term: "Neurons", def: "Nerve cells that transmit electrical and chemical signals; made of dendrites, a cell body, and an axon" },
      { term: "Skeletal System", def: "The framework of bones that supports the body, protects organs, and allows movement" },
      { term: "Muscular System", def: "The muscles that produce movement, maintain posture, and generate heat" },
      { term: "Immune System", def: "The body's defense network that fights off germs and infections" },
      { term: "Metabolism", def: "All the chemical processes that convert food into energy; includes breaking down and building up molecules" },
      { term: "Homeostasis", def: "The body's ability to keep stable internal conditions like temperature and blood sugar" },
    ],
    "Fitness": [
      { term: "Aerobic Exercise", def: "Sustained activity that raises heart rate using oxygen — running, cycling, swimming" },
      { term: "Anaerobic Exercise", def: "Short, high-intensity activity that builds strength using stored energy — weight lifting, sprinting" },
      { term: "Strength Training", def: "Exercise using resistance to build muscle strength and endurance" },
      { term: "Flexibility", def: "The range of motion of a joint; improved by stretching and mobility work" },
      { term: "Endurance", def: "The ability to sustain physical activity over a long period without tiring" },
      { term: "Resting Heart Rate", def: "The number of heartbeats per minute at rest; lower generally indicates better fitness" },
      { term: "Warm-Up", def: "Light activity before exercise that prepares muscles and reduces injury risk" },
      { term: "BMI", def: "Body Mass Index; weight in kg divided by height in meters squared; a rough weight-category screen" },
      { term: "Cardio", def: "Exercise focused on the heart and lungs to improve cardiovascular fitness" },
      { term: "Recovery", def: "Rest and repair time after exercise that lets muscles rebuild and grow stronger" },
    ],
    "Nutrition": [
      { term: "Macronutrients", def: "Nutrients needed in large amounts for energy: carbohydrates, proteins, and fats" },
      { term: "Carbohydrates", def: "The body's main energy source, found in grains, fruits, and vegetables" },
      { term: "Protein", def: "A macronutrient that builds and repairs tissue; found in meat, beans, eggs, and dairy" },
      { term: "Fats", def: "A concentrated energy source that helps absorb certain vitamins; healthiest as unsaturated fats" },
      { term: "Fiber", def: "Indigestible plant material that aids digestion and helps you feel full" },
      { term: "Vitamins", def: "Micronutrients the body needs in small amounts for normal function, like vitamins A, C, and D" },
      { term: "Minerals", def: "Inorganic nutrients like calcium and iron needed for bones, blood, and other functions" },
      { term: "Calorie", def: "A unit of energy that food provides to the body" },
      { term: "Vitamin C", def: "A nutrient in citrus fruits that supports the immune system and iron absorption" },
      { term: "Hydration", def: "Maintaining enough water in the body for temperature control, joints, and nutrient transport" },
    ],
    "Mental Health": [
      { term: "Stress", def: "The body's physical and emotional response to a demand or challenge" },
      { term: "Anxiety", def: "A feeling of worry, nervousness, or unease about something with an uncertain outcome" },
      { term: "Resilience", def: "The ability to recover from or adapt well in the face of stress and adversity" },
      { term: "Mindfulness", def: "The practice of paying full attention to the present moment without judgment" },
      { term: "Self-Esteem", def: "A person's overall sense of their own worth or value" },
      { term: "Coping Mechanism", def: "A strategy used to manage stress, difficult emotions, or a challenging situation" },
      { term: "Burnout", def: "A state of physical and emotional exhaustion caused by prolonged stress, often from work or school" },
      { term: "Sleep Hygiene", def: "Habits and practices that support consistent, good-quality sleep, like a regular bedtime" },
      { term: "Social Support", def: "The emotional and practical help provided by friends, family, or community" },
      { term: "Growth Mindset", def: "The belief that abilities and intelligence can be developed through effort and practice" },
    ],
  },
  "Computer Science": {
    "Coding Basics": [
      { term: "Variable", def: "A named container that stores a value, which can change as a program runs" },
      { term: "Function", def: "A reusable, named block of code that performs a task and can take inputs and return a result" },
      { term: "Loop", def: "A structure that repeats code until a condition is met; common types are for and while loops" },
      { term: "Conditional", def: "An if/else statement that runs different code depending on whether a condition is true" },
      { term: "Boolean", def: "A data type with only two values, true or false, used for logic" },
      { term: "Array", def: "An ordered list that stores multiple values under a single variable name" },
      { term: "String", def: "A data type representing text, a sequence of characters" },
      { term: "Integer", def: "A data type for whole numbers, positive or negative, without decimals" },
      { term: "Syntax", def: "The set of rules that defines how valid code must be written in a language" },
      { term: "Debugging", def: "The process of finding and fixing errors (bugs) in a program" },
    ],
    "The Internet": [
      { term: "IP Address", def: "A unique numeric label for each device on a network so data reaches the right place" },
      { term: "URL", def: "The web address that identifies a page, like https://example.com" },
      { term: "HTML", def: "HyperText Markup Language; the code that structures the content of web pages" },
      { term: "Browser", def: "Software like Chrome or Safari that requests and displays web pages" },
      { term: "Server", def: "A computer that stores websites or data and sends it to clients that request it" },
      { term: "HTTP", def: "The protocol browsers and servers use to exchange web pages; HTTPS is its secure version" },
      { term: "DNS", def: "The Domain Name System; translates website names into IP addresses" },
      { term: "Encryption", def: "Scrambling data so only authorized parties can read it, protecting privacy online" },
      { term: "Wi-Fi", def: "A technology that connects devices to a network wirelessly using radio waves" },
      { term: "Algorithm", def: "A step-by-step set of instructions for solving a problem or completing a task" },
    ],
    "Data Structures": [
      { term: "Array", def: "A fixed-size, ordered collection of elements stored in contiguous memory, accessed by index" },
      { term: "Linked List", def: "A sequence of nodes where each one points to the next, allowing easy insertion/removal but no direct index access" },
      { term: "Stack", def: "A Last-In-First-Out (LIFO) structure — the most recently added item is the first one removed" },
      { term: "Queue", def: "A First-In-First-Out (FIFO) structure — items are removed in the order they were added" },
      { term: "Hash Table", def: "A structure that maps keys to values using a hash function, giving very fast average lookups" },
      { term: "Binary Tree", def: "A tree structure where each node has at most two children, often used for fast searching" },
      { term: "Big O Notation", def: "A way of describing how an algorithm's runtime or memory use grows as the input size grows" },
      { term: "Recursion", def: "A function that solves a problem by calling itself on a smaller version of that problem" },
      { term: "Sorting Algorithm", def: "A method for arranging elements in order, such as bubble sort, merge sort, or quicksort" },
      { term: "Graph", def: "A structure of nodes (vertices) connected by edges, used to model networks and relationships" },
    ],
    "Cybersecurity Basics": [
      { term: "Phishing", def: "A scam that tricks someone into revealing sensitive information, often through a fake email or website" },
      { term: "Malware", def: "Malicious software designed to damage, disrupt, or gain unauthorized access to a system" },
      { term: "Firewall", def: "A security system that monitors and controls incoming and outgoing network traffic based on set rules" },
      { term: "Two-Factor Authentication", def: "A login method requiring two separate proofs of identity, like a password plus a phone code" },
      { term: "Strong Password", def: "A long, unique password mixing letters, numbers, and symbols that's hard to guess or crack" },
      { term: "VPN", def: "A Virtual Private Network; encrypts internet traffic and hides a user's real IP address" },
      { term: "Ransomware", def: "Malware that locks or encrypts a victim's files until a ransom is paid" },
      { term: "Social Engineering", def: "Manipulating people (rather than systems) into giving up confidential information" },
      { term: "Data Breach", def: "An incident where protected or sensitive information is accessed without authorization" },
      { term: "Software Update", def: "A patch that fixes bugs or security vulnerabilities in existing software" },
    ],
  },
  "General Knowledge": {
    "Quick Facts (True/False)": [
      { type: "tf", term: "The Great Wall of China is visible from space with the naked eye.", def: "False", note: "It is far too narrow to see unaided from orbit — a popular myth." },
      { type: "tf", term: "Lightning never strikes the same place twice.", def: "False", note: "Tall structures like the Empire State Building are struck many times a year." },
      { type: "tf", term: "Honey never spoils if stored properly.", def: "True", note: "Its low moisture and acidity keep bacteria from growing; edible honey has been found in ancient tombs." },
      { type: "tf", term: "Humans only use 10% of their brains.", def: "False", note: "Brain scans show nearly all of the brain is active over a day." },
      { type: "tf", term: "Water conducts electricity even when it is perfectly pure.", def: "False", note: "Pure water is a poor conductor; dissolved minerals are what carry the current." },
      { type: "tf", term: "Bats are blind.", def: "False", note: "Bats can see; many also use echolocation to navigate in the dark." },
      { type: "tf", term: "Goldfish have a memory of only a few seconds.", def: "False", note: "Studies show they can remember things for months." },
      { type: "tf", term: "A day on Venus is longer than its year.", def: "True", note: "Venus rotates so slowly that one spin takes longer than one orbit of the Sun." },
      { type: "tf", term: "Sound travels faster in water than in air.", def: "True", note: "Water is denser, so sound moves through it about four times faster." },
      { type: "tf", term: "Sharks are mammals.", def: "False", note: "Sharks are fish; they breathe with gills and are not warm-blooded like mammals." },
    ],
    "World Trivia": [
      { type: "q", term: "What is the largest planet in our solar system?", def: "Jupiter", note: "It is so big that all other planets could fit inside it." },
      { type: "q", term: "Which ocean is the deepest?", def: "The Pacific Ocean", note: "Its Mariana Trench reaches about 11,000 meters deep." },
      { type: "q", term: "How many continents are there on Earth?", def: "Seven", note: "Asia, Africa, North America, South America, Antarctica, Europe, and Australia." },
      { type: "q", term: "What is the smallest country in the world?", def: "Vatican City", note: "It covers only about 44 hectares inside Rome." },
      { type: "q", term: "Which planet is known as the Red Planet?", def: "Mars", note: "Iron oxide (rust) on its surface gives it a reddish color." },
      { type: "q", term: "What is the tallest mountain on Earth?", def: "Mount Everest", note: "It rises about 8,849 meters above sea level." },
      { type: "q", term: "What is the longest river in the world?", def: "The Nile", note: "It flows about 6,650 km through northeastern Africa (the Amazon is a close rival)." },
      { type: "q", term: "How many bones are in the adult human body?", def: "206", note: "Babies are born with about 300, which fuse together as they grow." },
      { type: "tf", term: "The Sahara is the largest hot desert in the world.", def: "True", note: "It spans about 9.2 million square kilometers across North Africa." },
      { type: "tf", term: "The Amazon rainforest produces about 20% of the world's oxygen.", def: "True", note: "It's often called the 'lungs of the planet,' though the exact share is debated." },
    ],
    "Geography Trivia": [
      { type: "q", term: "What is the largest country by land area?", def: "Russia", note: "It spans 11 time zones across Europe and Asia." },
      { type: "q", term: "What is the most populous country in the world?", def: "India", note: "It overtook China as the world's most populous country in 2023." },
      { type: "q", term: "What is the capital of Australia?", def: "Canberra", note: "Many assume it's Sydney or Melbourne, but Canberra was purpose-built as the capital." },
      { type: "q", term: "Which desert is the largest in the world?", def: "Antarctica", note: "A desert is defined by low precipitation, not heat — Antarctica qualifies as the largest cold desert." },
      { type: "q", term: "What is the smallest continent?", def: "Australia", note: "It's the only continent that's also a single country." },
      { type: "q", term: "Which African country has the most pyramids?", def: "Sudan", note: "Sudan has over 200 pyramids, more than Egypt's roughly 100." },
      { type: "q", term: "What is the longest mountain range in the world?", def: "The Andes", note: "It stretches about 7,000 km along South America's western coast." },
      { type: "q", term: "Which country has the most natural lakes?", def: "Canada", note: "It holds more lakes than the rest of the world's countries combined." },
      { type: "tf", term: "The equator passes through Brazil.", def: "True", note: "It crosses northern Brazil, including part of the Amazon rainforest." },
      { type: "tf", term: "Mount Kilimanjaro is located in Kenya.", def: "False", note: "It's actually in Tanzania, near the border with Kenya." },
    ],
  },
};

// Every "Folder — Subfolder" combo in the premade library, used as the subject picker's options.
const SUBJECT_OPTIONS = Object.entries(PREMADE_LIBRARY).flatMap(([folder, subs]) => Object.keys(subs).map(sub => `${folder} — ${sub}`));

// Streak reward path (click the streak chip to see it) — pass a milestone once and it's
// claimed for good, awarding XP and sometimes a Streak Freeze (auto-covers one missed day).
const STREAK_REWARDS = [
  { days: 3,   label: "Warm Up",    xp: 15,  freeze: 0 },
  { days: 7,   label: "One Week",   xp: 30,  freeze: 1 },
  { days: 14,  label: "Two Weeks",  xp: 50,  freeze: 0 },
  { days: 30,  label: "One Month",  xp: 100, freeze: 1 },
  { days: 60,  label: "Two Months", xp: 150, freeze: 1 },
  { days: 100, label: "Century",    xp: 300, freeze: 2 },
];

const RARITY_COLORS = { common: "#94a3b8", rare: "#3b82f6", epic: "#a855f7", legendary: "#f59e0b", mythical: "#db2777" };

const BADGES = [
  { id: "b1", name: "First Card", desc: "Create your first flashcard", icon: "C", xp: 10, rarity: "common", cat: "Getting Started" },
  { id: "b2", name: "Scholar", desc: "Study for 10 days in a row", icon: "S", xp: 60, rarity: "rare", cat: "Streaks" },
  { id: "b3", name: "Quiz Master", desc: "Score 100% on a quiz", icon: "Q", xp: 30, rarity: "rare", cat: "Mastery" },
  { id: "b4", name: "Night Owl", desc: "Study after 11 PM", icon: "N", xp: 15, rarity: "common", cat: "Special" },
  { id: "b5", name: "Collector", desc: "Create 7 study sets", icon: "5", xp: 45, rarity: "rare", cat: "Collector" },
  { id: "b6", name: "Speed Demon", desc: "Finish Match game in under 20s", icon: "SD", xp: 40, rarity: "epic", cat: "Mastery" },
  { id: "b7", name: "Legend", desc: "Reach Level 15", icon: "L", xp: 250, rarity: "legendary", cat: "Mastery" },
  { id: "b8", name: "Uploaded", desc: "Add your first file to the bin", icon: "U", xp: 10, rarity: "common", cat: "Getting Started" },
  { id: "b9", name: "AI Whisperer", desc: "Use the Tutor 15 times in one conversation", icon: "AI", xp: 30, rarity: "rare", cat: "Special" },
  { id: "b10", name: "Snapper", desc: "Create flashcards from a photo", icon: "Ph", xp: 20, rarity: "common", cat: "Getting Started" },
  { id: "b11", name: "Planner", desc: "Add 5 test dates to the calendar", icon: "Pl", xp: 25, rarity: "common", cat: "Getting Started" },
  { id: "b12", name: "Unstoppable", desc: "Complete a 45-day study streak", icon: "30", xp: 180, rarity: "legendary", cat: "Streaks" },
  { id: "b13", name: "Polymath", desc: "Reach 100% mastery across 3 subjects at once", icon: "PM", xp: 320, rarity: "mythical", cat: "Mastery" },
  { id: "b14", name: "Eternal Flame", desc: "Hold a 150-day study streak", icon: "EF", xp: 450, rarity: "mythical", cat: "Streaks" },
  { id: "b15", name: "The Architect", desc: "Build 75 study sets of your own", icon: "AR", xp: 400, rarity: "mythical", cat: "Collector" },
  { id: "b16", name: "Note Taker", desc: "Write your first note", icon: "NT", xp: 10, rarity: "common", cat: "Getting Started" },
  { id: "b17", name: "Shuffler", desc: "Reshuffle a flashcard deck", icon: "SF", xp: 10, rarity: "common", cat: "Special" },
  { id: "b18", name: "Focused", desc: "Complete a Test or Match", icon: "FO", xp: 15, rarity: "common", cat: "Getting Started" },
  { id: "b19", name: "Customizer", desc: "Pick a profile character", icon: "CU", xp: 10, rarity: "common", cat: "Special" },
  { id: "b20", name: "Bin Diver", desc: "Add 15 files to the bin", icon: "BD", xp: 30, rarity: "rare", cat: "Collector" },
  { id: "b21", name: "True Believer", desc: "Ace a true/false question", icon: "TF", xp: 15, rarity: "common", cat: "Mastery" },
  { id: "b22", name: "Quiz Whiz", desc: "Score 90% or higher on a test", icon: "QW", xp: 55, rarity: "rare", cat: "Mastery" },
  { id: "b23", name: "Linguist", desc: "Switch the app to another language", icon: "LG", xp: 30, rarity: "rare", cat: "Special" },
  { id: "b24", name: "Bookworm", desc: "Study 20 different sets", icon: "BW", xp: 60, rarity: "rare", cat: "Collector" },
  { id: "b25", name: "Deep Diver", desc: "Make a set from a PowerPoint or Excel file", icon: "DD", xp: 70, rarity: "epic", cat: "Mastery" },
  { id: "b26", name: "Centurion", desc: "Earn 2,500 total XP", icon: "CN", xp: 110, rarity: "epic", cat: "Mastery" },
  { id: "b27", name: "Flawless", desc: "Get a perfect score on 10 tests", icon: "FL", xp: 130, rarity: "epic", cat: "Mastery" },
  { id: "b28", name: "Marathoner", desc: "Complete 25 Tests or Matches total", icon: "MA", xp: 100, rarity: "epic", cat: "Streaks" },
  { id: "b29", name: "Iron Will", desc: "Hold a 250-day study streak", icon: "IW", xp: 550, rarity: "mythical", cat: "Streaks" },
  { id: "b30", name: "Set Machine", desc: "Build 150 study sets of your own", icon: "SM", xp: 500, rarity: "mythical", cat: "Collector" },
  { id: "b31", name: "10K Club", desc: "Earn 10,000 total XP", icon: "10K", xp: 300, rarity: "legendary", cat: "Mastery" },
  { id: "b32", name: "Archivist", desc: "Add 50 files to the bin", icon: "AC", xp: 90, rarity: "epic", cat: "Collector" },
  { id: "b33", name: "Tutor's Pet", desc: "Send 100 messages to Tutor, lifetime", icon: "TP", xp: 120, rarity: "epic", cat: "Special" },
  { id: "b34", name: "Wordsmith", desc: "Write 25 notes", icon: "WS", xp: 60, rarity: "rare", cat: "Collector" },
  { id: "b35", name: "Perfect Storm", desc: "Reach 100% mastery across 4 subjects at once", icon: "PS", xp: 600, rarity: "mythical", cat: "Mastery" },
  { id: "b36", name: "Grandmaster", desc: "Earn every other badge", icon: "GM", xp: 1000, rarity: "mythical", cat: "Special" },
  // Mythical stays capped at 7 (above) — the rarest tier, on purpose. Everything below adds to
  // the other tiers instead, so mythical is the smallest club in the badge case.
  { id: "b37", name: "Century", desc: "Reach Level 25", icon: "C2", xp: 400, rarity: "legendary", cat: "Mastery" },
  { id: "b38", name: "50K Club", desc: "Earn 50,000 total XP", icon: "50K", xp: 700, rarity: "legendary", cat: "Mastery" },
  { id: "b39", name: "Centennial", desc: "Hold a 100-day study streak", icon: "CT", xp: 260, rarity: "legendary", cat: "Streaks" },
  { id: "b40", name: "Vault Keeper", desc: "Add 100 files to the bin", icon: "VK", xp: 150, rarity: "legendary", cat: "Collector" },
  { id: "b41", name: "Novelist", desc: "Write 75 notes", icon: "NV", xp: 140, rarity: "legendary", cat: "Collector" },
  { id: "b42", name: "Perfect Season", desc: "Get a perfect score on 25 tests", icon: "PF", xp: 200, rarity: "epic", cat: "Mastery" },
  { id: "b43", name: "Dual Mastery", desc: "Reach 100% mastery across 2 subjects at once", icon: "DM", xp: 160, rarity: "epic", cat: "Mastery" },
  { id: "b44", name: "Voice of Reason", desc: "Dictate a message to the Tutor", icon: "VR", xp: 15, rarity: "common", cat: "Special" },
  { id: "b45", name: "Picture This", desc: "Generate an image with the Tutor", icon: "PT", xp: 20, rarity: "common", cat: "Special" },
  { id: "b46", name: "Organizer", desc: "Drag a set or note into a folder", icon: "OR", xp: 15, rarity: "common", cat: "Special" },
  { id: "b47", name: "Sharer", desc: "Make a set public", icon: "SH", xp: 25, rarity: "rare", cat: "Special" },
  { id: "b48", name: "On Demand", desc: "Ask the Tutor to build you a test", icon: "OD", xp: 25, rarity: "rare", cat: "Special" },
  { id: "b49", name: "Early Bird", desc: "Study before 6 AM", icon: "EB", xp: 15, rarity: "common", cat: "Special" },
];

const THEMES = {
  sage:   { primary: "#9CAF88", light: "#E6EADF", deep: "#4A6741", gold: "#D9B45C" },
  forest: { primary: "#4A6741", light: "#DDE5D6" },
  gold:   { primary: "#D9B45C", light: "#F6EBD2" },
  teal:   { primary: "#0d9488", light: "#ccfbf1", deep: "#0f766e", gold: "#D9B45C" },
  indigo: { primary: "#6366f1", light: "#e0e7ff" },
  rose:   { primary: "#e11d48", light: "#ffe4e6" },
  ocean:  { primary: "#0284c7", light: "#e0f2fe" },
  sunset: { primary: "#ea580c", light: "#fed7aa" },
  slate:  { primary: "#475569", light: "#e2e8f0" },
};

// Minimal mode's one accent — deliberately not the app's generic teal-on-cream default.
// Used for primary buttons, active states, links, progress bars, focus rings — nowhere else.

// Minimal mode uses a small emoji per subject instead of a colored dot/stripe — warmer,
// on-brand for the teen audience, per the reference mockup.
const SUBJECT_EMOJI = { "Math": "📐", "Science": "🧬", "Social Studies": "🏛️", "Reading & Writing": "📚", "Health & Fitness": "💪", "Other": "📁" };
const STANDARD_SUBJECTS = Object.keys(SUBJECT_EMOJI).filter(s => s !== "Other");

const BG_OPTIONS = {
  cream:     { hex: "#F0EAD6", dark: false, label: "Cream" },
  white:     { hex: "#ffffff", dark: false, label: "White" },
  mint:      { hex: "#f0fdf4", dark: false, label: "Mint" },
  lavender:  { hex: "#faf5ff", dark: false, label: "Lavender" },
  peach:     { hex: "#fff7ed", dark: false, label: "Peach" },
  sky:       { hex: "#f0f9ff", dark: false, label: "Sky" },
  charcoal:  { hex: "#1e293b", dark: true,  label: "Charcoal" },
  navy:      { hex: "#0f1729", dark: true,  label: "Deep Navy" },
  darkblue:  { hex: "#1a2744", dark: true,  label: "Dark Blue" },
  darkgreen: { hex: "#0d1f1a", dark: true,  label: "Dark Forest" },
  darkpurple:{ hex: "#1a1030", dark: true,  label: "Dark Purple" },
  midnight:  { hex: "#0a0e1a", dark: true,  label: "Midnight" },
};

// ============================================================
// LANGUAGES — chrome (nav, titles, key headings) translate live.
// Body content stays in English; missing entries fall back to English.
// ============================================================
const LANG_CODES = {
  English: "en", "Español": "es", "Français": "fr", "Deutsch": "de", "Português": "pt",
  "Italiano": "it", "中文": "zh", "日本語": "ja", "한국어": "ko", "العربية": "ar", "हिन्दी": "hi", "Русский": "ru",
};
const TRANSLATIONS = {
  "Home":            { es: "Inicio", fr: "Accueil", de: "Start", pt: "Início", it: "Home", zh: "主页", ja: "ホーム", ko: "홈", ar: "الرئيسية", hi: "होम", ru: "Главная" },
  "Explore":         { es: "Explorar", fr: "Explorer", de: "Entdecken", pt: "Explorar", it: "Esplora", zh: "探索", ja: "さがす", ko: "탐색", ar: "استكشاف", hi: "खोजें", ru: "Обзор" },
  "Calendar":        { es: "Calendario", fr: "Calendrier", de: "Kalender", pt: "Calendário", it: "Calendario", zh: "日历", ja: "カレンダー", ko: "캘린더", ar: "التقويم", hi: "कैलेंडर", ru: "Календарь" },
  "Tutor":           { es: "Tutor", fr: "Tuteur", de: "Tutor", pt: "Tutor", it: "Tutor", zh: "导师", ja: "チューター", ko: "튜터", ar: "مدرّس", hi: "ट्यूटर", ru: "Репетитор" },
  "Focus Mode":      { es: "Modo concentración", fr: "Mode focus", de: "Fokusmodus", pt: "Modo foco", it: "Modalità focus", zh: "专注模式", ja: "集中モード", ko: "집중 모드", ar: "وضع التركيز", hi: "फोकस मोड", ru: "Фокус" },
  "Library":         { es: "Biblioteca", fr: "Bibliothèque", de: "Bibliothek", pt: "Biblioteca", it: "Libreria", zh: "资料库", ja: "ライブラリ", ko: "라이브러리", ar: "المكتبة", hi: "लाइब्रेरी", ru: "Библиотека" },
  "Resource Bin":    { es: "Archivos", fr: "Fichiers", de: "Dateien", pt: "Arquivos", it: "File", zh: "文件库", ja: "ファイル", ko: "파일", ar: "الملفات", hi: "फ़ाइलें", ru: "Файлы" },
  "Notes":           { es: "Notas", fr: "Notes", de: "Notizen", pt: "Notas", it: "Note", zh: "笔记", ja: "ノート", ko: "노트", ar: "الملاحظات", hi: "नोट्स", ru: "Заметки" },
  "Badges":          { es: "Insignias", fr: "Badges", de: "Abzeichen", pt: "Emblemas", it: "Distintivi", zh: "徽章", ja: "バッジ", ko: "배지", ar: "الأوسمة", hi: "बैज", ru: "Награды" },
  "Progress":        { es: "Progreso", fr: "Progrès", de: "Fortschritt", pt: "Progresso", it: "Progresso", zh: "进度", ja: "進捗", ko: "진행", ar: "التقدّم", hi: "प्रगति", ru: "Прогресс" },
  "Settings":        { es: "Ajustes", fr: "Paramètres", de: "Einstellungen", pt: "Configurações", it: "Impostazioni", zh: "设置", ja: "設定", ko: "설정", ar: "الإعدادات", hi: "सेटिंग्स", ru: "Настройки" },
  "Study":           { es: "Estudiar", fr: "Étudier", de: "Lernen", pt: "Estudar", it: "Studia", zh: "学习", ja: "学習", ko: "학습", ar: "دراسة", hi: "अध्ययन", ru: "Учёба" },
  "My Stuff":        { es: "Mis cosas", fr: "Mes affaires", de: "Meine Sachen", pt: "Minhas coisas", it: "Le mie cose", zh: "我的", ja: "マイデータ", ko: "내 항목", ar: "أغراضي", hi: "मेरा सामान", ru: "Моё" },
  "Create Set":      { es: "Crear conjunto", fr: "Créer un jeu", de: "Set erstellen", pt: "Criar conjunto", it: "Crea set", zh: "创建卡组", ja: "セット作成", ko: "세트 만들기", ar: "إنشاء مجموعة", hi: "सेट बनाएं", ru: "Создать набор" },
  "Welcome back!":   { es: "¡Bienvenido de nuevo!", fr: "Bon retour !", de: "Willkommen zurück!", pt: "Bem-vindo de volta!", it: "Bentornato!", zh: "欢迎回来！", ja: "おかえりなさい！", ko: "다시 오신 걸 환영해요!", ar: "مرحبًا بعودتك!", hi: "वापसी पर स्वागत है!", ru: "С возвращением!" },
  "day streak":      { es: "días seguidos", fr: "jours d'affilée", de: "Tage in Folge", pt: "dias seguidos", it: "giorni di fila", zh: "天连续", ja: "日連続", ko: "일 연속", ar: "أيام متتالية", hi: "दिन लगातार", ru: "дней подряд" },
  "Upcoming Tests":  { es: "Próximos exámenes", fr: "Examens à venir", de: "Anstehende Tests", pt: "Próximas provas", it: "Prossimi test", zh: "即将到来的考试", ja: "近日のテスト", ko: "다가오는 시험", ar: "الاختبارات القادمة", hi: "आगामी परीक्षाएं", ru: "Скоро тесты" },
  "Activities":      { es: "Actividades", fr: "Activités", de: "Aktivitäten", pt: "Atividades", it: "Attività", zh: "活动", ja: "アクティビティ", ko: "활동", ar: "الأنشطة", hi: "गतिविधियाँ", ru: "Занятия" },
  "Your Study Sets": { es: "Tus conjuntos", fr: "Vos jeux", de: "Deine Sets", pt: "Seus conjuntos", it: "I tuoi set", zh: "你的卡组", ja: "あなたのセット", ko: "내 세트", ar: "مجموعاتك", hi: "आपके सेट", ru: "Ваши наборы" },
  "View all":        { es: "Ver todo", fr: "Tout voir", de: "Alle ansehen", pt: "Ver tudo", it: "Vedi tutto", zh: "查看全部", ja: "すべて見る", ko: "모두 보기", ar: "عرض الكل", hi: "सभी देखें", ru: "Все" },
};
function makeTr(language) {
  const code = LANG_CODES[language] || "en";
  return (s) => (code === "en" ? s : (TRANSLATIONS[s] && TRANSLATIONS[s][code]) || s);
}


// ============================================================
// THEME HELPERS — all dark-aware colors live here
// ============================================================
// Minimal (Notion-style) mode is a toggle in Settings, fully reversible — it swaps this
// flat, low-color palette in for the normal theme's tokens. The user's chosen theme accent
// and background color still apply in minimal mode (dark backgrounds get the dark variant);
// flip the toggle off and every page reverts to its normal look, nothing is lost or rewritten.
const MINIMAL_T = {
  bg: "#FFFFFF",
  surface:   "#FFFFFF",
  surface2:  "#F7F7F5",
  border:    "#E9E9E7",
  text:      "#191919",
  textMuted: "#787774",
  header:    "#FBFBFA",
  inputBg:   "#FFFFFF",
  inputColor:"#191919",
};
const MINIMAL_T_DARK = {
  bg: "#191919",
  surface:   "#ffffff0a",
  surface2:  "#ffffff10",
  border:    "#ffffff1f",
  text:      "#e6e6e4",
  textMuted: "#9a9a97",
  header:    "#ffffff08",
  inputBg:   "#ffffff10",
  inputColor:"#e6e6e4",
};
// ============================================================
// SPACED REPETITION
// ============================================================
// Every study mode already has the same three outcomes (Didn't know / Almost / Got it) —
// this is what makes those actually decide WHEN a card comes back, not just how it looks in
// Progress. A simple Leitner-box scheme: each consecutive "Got it" pushes the card further
// out; anything less than a clean "Got it" pulls it back close (or resets it to due-now).
const REVIEW_INTERVALS_DAYS = [1, 3, 7, 14, 30];
function scheduleReview(card, confidence) {
  const today = new Date(); today.setHours(0, 0, 0, 0);
  if (confidence <= 0) return { confidence: 0, box: 0, dueDate: localDateStr(today) }; // due again right away
  if (confidence === 1) {
    const due = new Date(today); due.setDate(due.getDate() + 1);
    return { confidence: 1, box: Math.max(1, card.box || 0), dueDate: localDateStr(due) };
  }
  const box = Math.min((card.box || 0) + 1, REVIEW_INTERVALS_DAYS.length - 1);
  const due = new Date(today); due.setDate(due.getDate() + REVIEW_INTERVALS_DAYS[box]);
  return { confidence: 2, box, dueDate: localDateStr(due) };
}
// Socratic hint, shared across every study mode (flashcards, quiz, learn) — a nudge toward the
// answer the student is STILL trying to reach, never the answer itself. `priorHints` (if the
// student asks again on the same question) tells the model to go a little further than last
// time instead of just repeating the same hint.
async function socraticHint(question, answer, priorHints = []) {
  const already = priorHints.length
    ? ` Hints already given, from least to most revealing so far: ${priorHints.map((h, i) => `(${i + 1}) ${h}`).join(" ")} — make this NEXT one a bit more specific/revealing than the last, but still short of the actual answer.`
    : "";
  try {
    const text = await callAI(
      "You are a Socratic tutor. The student is actively trying to answer a question themselves and has NOT answered yet — your job is to help them get there on their own, not to tell them. Give ONE short hint: a guiding question, a related fact, or a nudge toward the right way of thinking about it. Never state the answer, never paraphrase it closely enough that it's obviously the same thing, and never confirm or deny anything since they haven't answered yet. Plain text, 1-2 sentences, no markdown, no preamble like \"Hint:\"." + already,
      `Question/term: ${question}\nActual correct answer (for your reference ONLY — never reveal or closely paraphrase this): ${answer}`,
      120
    );
    return cleanTutor(text) || "";
  } catch { return ""; }
}
// The brief "Know! / Almost! / Didn't know" badge that pops up over a flashcard right after it's
// marked — same three outcomes and colors as the rating buttons, so the flash reads as a direct
// confirmation of what was just recorded rather than a new/separate thing.
const CARD_FEEDBACK = {
  0: { text: "Didn't know", color: "#ef4444" },
  1: { text: "Almost!", color: "#ca8a04" },
  2: { text: "Know!", color: "#16a34a" },
};
// No dueDate at all means it's never been studied — always due, same as an overdue one.
function isCardDue(card) {
  if (!card.dueDate) return true;
  const today = new Date(); today.setHours(0, 0, 0, 0);
  return new Date(card.dueDate + "T00:00:00") <= today;
}

function th(isDark, minimal) {
  if (minimal) return isDark ? MINIMAL_T_DARK : MINIMAL_T;
  return {
    bg:        isDark ? null : null, // set by BG_OPTIONS
    surface:   isDark ? "#ffffff14" : "#FBF8F0",
    surface2:  isDark ? "#ffffff0d" : "#F3EDE0",
    border:    isDark ? "#ffffff1a" : "#D8CFC0",
    text:      isDark ? "#e2e8f0"   : "#333333",
    textMuted: isDark ? "#94a3b8"   : "#6B655C",
    header:    isDark ? "#ffffff0f" : "#FBF8F0",
    inputBg:   isDark ? "#ffffff14" : "#FFFDF8",
    inputColor:isDark ? "#e2e8f0"   : "#333333",
  };
}

// Lets deeply-nested components (Btn, EmptyState, etc.) read whether Minimal mode is on
// without threading a new prop through every call site in the file.
const MinimalModeContext = createContext(false);
// Same idea for dark backgrounds — minimal mode needs it to pick light-vs-dark flat styles.
const DarkModeContext = createContext(false);
// Whether to render math as real typeset LaTeX (via KaTeX — fractions, roots, exponents,
// sums, everything) vs the plain-Unicode approximation. Read by <MathText> deep in the render
// tree without prop-threading; toggled from Settings. Defaults on so math looks right out of
// the box.
const LatexModeContext = createContext(true);
// Narrow / touch layout. Read deep in the tree (HomePage etc.) so pages can drop
// nonessential chrome and shrink controls on phones without prop-threading.
const MobileModeContext = createContext(false);

// Animated loading ellipsis for pending states ("Signing in", "Generating terms", …).
// Renders three dots that reveal in sequence then reset, driven by the .fm-dots CSS
// (defined in the global <style> block). Drop it right after a label with no trailing
// period: <>Signing in<Dots /></>. Screen readers get a static "…" so the animation
// isn't announced as changing text.
function Dots() {
  return (
    <span className="fm-dots"><b aria-hidden="true">.</b><b aria-hidden="true">.</b><b aria-hidden="true">.</b><span style={{ position: "absolute", width: 1, height: 1, overflow: "hidden", clip: "rect(0 0 0 0)" }}>…</span></span>
  );
}
// CSS that drives <Dots />. Kept as one string so it can be injected into every
// <style> block the app renders (the main app AND the pre-login shared block), so
// the animation works on the sign-in screen too — not just inside the app shell.
const FM_DOTS_CSS = `
  .fm-dots { display: inline-block; width: 1.05em; text-align: left; letter-spacing: 0.02em; }
  .fm-dots > b { font-weight: inherit; opacity: 0; }
  .fm-dots > b:nth-child(1) { animation: fmDots1 1.4s infinite; }
  .fm-dots > b:nth-child(2) { animation: fmDots2 1.4s infinite; }
  .fm-dots > b:nth-child(3) { animation: fmDots3 1.4s infinite; }
  @keyframes fmDots1 { 0%,20%{opacity:0} 25%,95%{opacity:1} 100%{opacity:0} }
  @keyframes fmDots2 { 0%,45%{opacity:0} 50%,95%{opacity:1} 100%{opacity:0} }
  @keyframes fmDots3 { 0%,70%{opacity:0} 75%,95%{opacity:1} 100%{opacity:0} }
  @media (prefers-reduced-motion: reduce) { .fm-dots > b { opacity: 1; animation: none; } }
`;

// Keeps a popup/modal/dropdown mounted for a bit after it's told to close, so it can play
// an exit animation instead of just vanishing. `open` drives entrance/exit; `rendered`
// tells the caller whether to render at all; `closing` tells it which animation to play.
function useExitAnimation(open, duration = 180) {
  const [rendered, setRendered] = useState(open);
  const [closing, setClosing] = useState(false);
  useEffect(() => {
    if (open) {
      setRendered(true);
      setClosing(false);
    } else if (rendered) {
      setClosing(true);
      const t = setTimeout(() => { setRendered(false); setClosing(false); }, duration);
      return () => clearTimeout(t);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  return { rendered, closing };
}

// Geometric hit-test against every registered drop zone, instead of document.elementFromPoint.
// elementFromPoint only finds a target when the pointer's exact pixel is topmost over that
// element — a toast, a badge, a sub-pixel gap between rows, or anything else briefly stacked on
// top at that coordinate makes it silently return the wrong thing, which reads as "the drop just
// didn't work." Checking every zone's actual rect directly doesn't have that failure mode.
function hitTestDropFolder(x, y) {
  const zones = document.querySelectorAll("[data-drop-folder]");
  for (const zone of zones) {
    const r = zone.getBoundingClientRect();
    if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return zone.getAttribute("data-drop-folder");
  }
  return null; // distinct from "" (a real drop zone: the Unfiled bar)
}

// Pointer-events-based drag-and-drop, shared by the Library (sets) and Notes pages for dragging
// an item into a folder. Native HTML5 drag-and-drop (the `draggable` attribute + drag events)
// NEVER fires on touchscreens — that's a web-platform limit, not a bug — so anything meant to
// work on a phone has to be built on pointer events instead, which fire uniformly for mouse and
// touch. A drop target just needs a `data-drop-folder="FolderName"` attribute (empty string for
// "unfiled").
// onAttachToTutor is optional — when given, dropping onto whatever's marked
// data-drop-tutor (the floating Tutor panel) attaches the dragged item instead of filing
// it into a folder. Checked with elementFromPoint since there's only ever one such target,
// unlike the many possible data-drop-folder zones hitTestDropFolder searches.
function useFolderDrag(onDrop, onAttachToTutor) {
  const [draggedId, setDraggedId] = useState(null);
  const [draggedLabel, setDraggedLabel] = useState("");
  const [dragOverFolder, setDragOverFolder] = useState(null);
  const [ghostPos, setGhostPos] = useState(null); // { x, y } once the drag has actually started
  const stateRef = useRef({ id: null, label: "", startX: 0, startY: 0, active: false });
  const onDropRef = useRef(onDrop);
  onDropRef.current = onDrop;
  const onAttachRef = useRef(onAttachToTutor);
  onAttachRef.current = onAttachToTutor;
  // Set right after a real drag completes so the tap-to-open click that naturally follows
  // pointerup doesn't also fire — consumed (and cleared) the moment it's checked.
  const suppressClickRef = useRef(false);

  useEffect(() => {
    const onMove = (e) => {
      const s = stateRef.current;
      if (!s.id) return;
      if (!s.active) {
        // A short activation distance so picking something up feels immediate rather than
        // requiring a deliberate, longer drag before anything visibly happens.
        if (Math.hypot(e.clientX - s.startX, e.clientY - s.startY) < 4) return;
        s.active = true;
        setDraggedId(s.id);
        setDraggedLabel(s.label);
      }
      setGhostPos({ x: e.clientX, y: e.clientY });
      setDragOverFolder(hitTestDropFolder(e.clientX, e.clientY));
    };
    const onUp = (e) => {
      const s = stateRef.current;
      if (s.active) {
        suppressClickRef.current = true;
        const tutorTarget = onAttachRef.current && document.elementFromPoint(e.clientX, e.clientY)?.closest("[data-drop-tutor]");
        if (tutorTarget) {
          onAttachRef.current(s.id);
        } else {
          const folder = hitTestDropFolder(e.clientX, e.clientY);
          // Landing on a recognized zone (a folder's box, or the explicit Unfiled bar) files it
          // there. Landing anywhere else — outside every folder box entirely — pulls it out of
          // whatever folder it's currently in, the same as dropping on the Unfiled bar, so you
          // don't have to hunt down that bar (which may be scrolled off-screen) just to get a
          // file out of a folder.
          onDropRef.current(s.id, folder !== null ? folder : "");
        }
      }
      stateRef.current = { id: null, label: "", startX: 0, startY: 0, active: false };
      setDraggedId(null); setDraggedLabel(""); setDragOverFolder(null); setGhostPos(null);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
  }, []);

  const start = (id, label) => (e) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    // A pointerdown on a button/menu nested inside the draggable row/card (the "⋯" actions
    // menu, "Start Flashcards", a folder-color swatch...) bubbles up here too, since pointerdown
    // always fires and bubbles before the click does — arming the drag for what's actually just
    // a button press is exactly what made every click "feel like" a drag attempt. The button's
    // own onClick calling stopPropagation() doesn't help; that only stops the click, and by then
    // this has already run.
    if (e.target.closest("button, a, input, textarea, select, [data-no-drag]")) return;
    stateRef.current = { id, label, startX: e.clientX, startY: e.clientY, active: false };
    // Locks the gesture to this element for the rest of the drag — without it, a fast or
    // slightly-off-element finger movement on mobile can let the browser reclaim the gesture
    // for its own scrolling mid-drag, which is exactly what "sometimes doesn't work" looks like.
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch {}
  };
  // Wrap a click handler with this so it's skipped exactly once when the pointer gesture that
  // just ended was actually a drag, not a tap.
  const guardClick = (fn) => (...args) => {
    if (suppressClickRef.current) { suppressClickRef.current = false; return; }
    fn(...args);
  };

  return { draggedId, draggedLabel, dragOverFolder, ghostPos, start, guardClick };
}

// Lets a file be dropped anywhere on a page (not just its small dedicated drop-zone box) —
// wrap the page's outer container with `zoneProps` and render the overlay while `active` is
// true. `onDrop` receives the raw DataTransfer (pass it to filesFromDataTransfer so a dropped
// folder still recurses, same as the existing dedicated drop-zones do).
function usePageFileDrop(onDrop) {
  const [active, setActive] = useState(false);
  const depth = useRef(0); // counts nested dragenter/leave so a child element's boundary doesn't flicker the overlay off
  const zoneProps = {
    onDragEnter: (e) => { if (!e.dataTransfer.types.includes("Files")) return; e.preventDefault(); depth.current++; setActive(true); },
    onDragOver: (e) => { if (!e.dataTransfer.types.includes("Files")) return; e.preventDefault(); },
    onDragLeave: (e) => { e.preventDefault(); depth.current = Math.max(0, depth.current - 1); if (depth.current === 0) setActive(false); },
    onDrop: (e) => {
      e.preventDefault();
      depth.current = 0;
      setActive(false);
      if (e.dataTransfer.files.length) onDrop(e.dataTransfer);
    },
  };
  return { active, zoneProps };
}

// Multi-select, shared by the Library, Notes, and Bin pages: a "Select" mode that arms a
// circular checkmark per item (tap the item anywhere to toggle it, not just the mark), plus
// rubber-band box selection — drag over empty space to select everything the box touches, like
// dragging a selection box on a desktop. `itemAttr` is the DOM attribute (no brackets, e.g.
// "data-set-id") each selectable row/card carries, used both to hit-test the marquee box against
// and to exclude real items from starting a marquee (a marquee only starts from genuinely empty
// space). Coordinates live in a ref, not state, so the pointermove listener isn't re-subscribed
// every frame — marqueeBox state exists only to re-render the visible rectangle.
function useMultiSelect(itemAttr) {
  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState(() => new Set());
  const toggleSelected = (id) => setSelectedIds(prev => {
    const next = new Set(prev);
    next.has(id) ? next.delete(id) : next.add(id);
    return next;
  });
  const clearSelection = () => setSelectedIds(new Set());
  const exitSelectMode = () => { setSelectMode(false); clearSelection(); };

  const marqueeRef = useRef({ active: false, startX: 0, startY: 0, x: 0, y: 0 });
  const [marqueeBox, setMarqueeBox] = useState(null); // { x1, y1, x2, y2 } in viewport coords, while dragging
  useEffect(() => {
    const onMove = (e) => {
      const s = marqueeRef.current;
      if (!s.active) return;
      s.x = e.clientX; s.y = e.clientY;
      setMarqueeBox({ x1: Math.min(s.startX, s.x), y1: Math.min(s.startY, s.y), x2: Math.max(s.startX, s.x), y2: Math.max(s.startY, s.y) });
    };
    const onUp = () => {
      const s = marqueeRef.current;
      if (s.active) {
        const x1 = Math.min(s.startX, s.x), x2 = Math.max(s.startX, s.x);
        const y1 = Math.min(s.startY, s.y), y2 = Math.max(s.startY, s.y);
        // A real drag, not just a stray click on empty space (which shouldn't wipe selection).
        if (x2 - x1 > 4 || y2 - y1 > 4) {
          const ids = new Set();
          document.querySelectorAll(`[${itemAttr}]`).forEach(el => {
            const r = el.getBoundingClientRect();
            if (r.left < x2 && r.right > x1 && r.top < y2 && r.bottom > y1) ids.add(el.getAttribute(itemAttr));
          });
          setSelectedIds(ids);
        }
      }
      marqueeRef.current = { active: false, startX: 0, startY: 0, x: 0, y: 0 };
      setMarqueeBox(null);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
  }, [itemAttr]);
  const startMarquee = (e) => {
    if (!selectMode) return;
    // Only from empty space — not an item, a button, an input, or a menu.
    if (e.target.closest(`[${itemAttr}], button, a, input, textarea, select, [data-menu-root]`)) return;
    marqueeRef.current = { active: true, startX: e.clientX, startY: e.clientY, x: e.clientX, y: e.clientY };
    setMarqueeBox({ x1: e.clientX, y1: e.clientY, x2: e.clientX, y2: e.clientY });
  };

  return { selectMode, setSelectMode, selectedIds, setSelectedIds, toggleSelected, clearSelection, exitSelectMode, marqueeBox, startMarquee };
}

// The visible rubber-band rectangle for useMultiSelect's marquee drag.
function MarqueeOverlay({ box, col, isDark }) {
  if (!box) return null;
  return createPortal(
    <div style={{
      position: "fixed", left: box.x1, top: box.y1, width: box.x2 - box.x1, height: box.y2 - box.y1,
      background: isDark ? col.primary + "22" : col.light, border: `1.5px solid ${col.primary}`, borderRadius: 4, zIndex: 9999, pointerEvents: "none",
    }} />,
    document.body
  );
}

// A shared confirmation step for anything destructive and permanent (deleting a file, a set, a
// folder and everything filed in it, a bulk selection) — previously every one of those fired
// instantly on a single click with no way to back out and no undo, the exact "accidental
// activation" trap this closes. Triggered via requestConfirm({ title, message, confirmLabel,
// onConfirm }) from anywhere in the tree (piped through sharedProps); Cancel or clicking the
// backdrop dismisses it with no side effects.
function ConfirmModal({ confirm, onCancel, onConfirm, T, isDark }) {
  // Resets every time a new confirm request comes in (including two of the same kind in a row —
  // this isn't just [!!confirm]) so a checked box from the last delete never silently carries
  // into the next one.
  const [dontAsk, setDontAsk] = useState(false);
  useEffect(() => { setDontAsk(false); }, [confirm]);
  if (!confirm) return null;
  return createPortal(
    <div onClick={onCancel} style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.6)", zIndex: 500, display: "flex", alignItems: "center", justifyContent: "center", padding: 20 }}>
      <div onClick={e => e.stopPropagation()} style={{ background: isDark ? "#141a24" : T.surface, borderRadius: 16, padding: 24, maxWidth: 380, width: "100%", border: `1px solid ${T.border}`, boxShadow: "var(--sh-lg)" }}>
        <div style={{ fontWeight: 700, fontSize: 16, color: T.text, marginBottom: confirm.message ? 8 : 20 }}>{confirm.title}</div>
        {confirm.message && <div style={{ fontSize: 13, color: T.textMuted, marginBottom: confirm.kind ? 16 : 20, lineHeight: 1.5 }}>{confirm.message}</div>}
        {/* Only offered when the caller names a `kind` — a stable per-action-type key so
            opting out here (persisted in requestConfirm's skipConfirms) only silences this
            one kind of delete, not every destructive action in the app. */}
        {confirm.kind && (
          <label style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 20, fontSize: 12, color: T.textMuted, cursor: "pointer" }}>
            <input type="checkbox" checked={dontAsk} onChange={e => setDontAsk(e.target.checked)} style={{ margin: 0, cursor: "pointer" }} />
            Don&apos;t ask me again
          </label>
        )}
        <div style={{ display: "flex", gap: 8 }}>
          <button onClick={onCancel} style={{ flex: 1, padding: "10px 0", borderRadius: 10, border: `1px solid ${T.border}`, background: "none", color: T.text, cursor: "pointer", fontSize: 13, fontWeight: 600 }}>Cancel</button>
          <button onClick={() => onConfirm(dontAsk)} style={{ flex: 1, padding: "10px 0", borderRadius: 10, border: "none", background: "#ef4444", color: "#fff", cursor: "pointer", fontSize: 13, fontWeight: 700 }}>{confirm.confirmLabel || "Delete"}</button>
        </div>
      </div>
    </div>,
    document.body
  );
}

// The floating preview that follows the pointer while a drag from useFolderDrag is active —
// styled to actually look like the card being moved (not just a text pill), centered on the
// pointer so it reads as "this is the thing you're holding," not a separate status indicator.
function DragGhost({ ghostPos, label, col, T }) {
  if (!ghostPos || !label) return null;
  return createPortal(
    <div style={{
      position: "fixed", left: ghostPos.x, top: ghostPos.y, zIndex: 9999, pointerEvents: "none",
      transform: "translate(-50%, -50%) rotate(-2deg)",
      display: "flex", alignItems: "center", gap: 8, maxWidth: 240,
      background: T.surface, border: `1px solid ${T.border}`, borderRadius: 14, padding: "10px 16px",
      boxShadow: "0 22px 44px rgba(0,0,0,0.35)",
    }}>
      <span style={{ width: 8, height: 8, borderRadius: "50%", background: col.primary, flexShrink: 0 }} />
      <span style={{ fontSize: 13, fontWeight: 700, color: T.text, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{label}</span>
    </div>,
    document.body
  );
}

// Speech-to-text dictation for the Tutor's message box, via the browser's built-in Web Speech
// API — no server round-trip, no API cost. Supported in Chrome/Edge/Safari; not in Firefox,
// which is why `supported` exists — the caller just doesn't render the mic button when false,
// rather than showing a button that would silently do nothing.
function useDictation(onResult, onError) {
  const [listening, setListening] = useState(false);
  const recRef = useRef(null);
  // Whether we're mid-restart after Chrome's silent auto-stop (see onend below) — a real
  // stop() from the user should NOT trigger that restart.
  const stoppingRef = useRef(false);
  const supported = typeof window !== "undefined" && !!(window.SpeechRecognition || window.webkitSpeechRecognition);

  // Every failure mode used to fall into an empty `catch {}`/`onerror = () => setListening(false)`
  // — permission denial, no secure context, no mic, whatever — so the button just silently did
  // nothing and looked broken. Surface what's actually wrong instead.
  const blockedMsg = () => `Microphone access is blocked. ${browserPermissionHelp("microphone")}`;
  const ERROR_MESSAGES = {
    "not-allowed": blockedMsg,
    "service-not-allowed": blockedMsg,
    "audio-capture": () => "No microphone found — check that one is connected and try again.",
    "network": () => "Dictation lost its connection — try again.",
  };
  // Once blocked, watch (where the browser lets us) for the student granting mic access from
  // wherever their browser puts that control, and start dictation itself the moment it's
  // granted — matching the camera's same retry pattern, so nothing more is needed once it's
  // allowed than what they already just did.
  const watchForMicGrant = () => {
    if (!navigator.permissions?.query) return;
    navigator.permissions.query({ name: "microphone" }).then(status => {
      const onchange = () => { if (status.state === "granted") { status.onchange = null; start(); } };
      status.onchange = onchange;
    }).catch(() => {});
  };

  const start = () => {
    if (typeof window !== "undefined" && window.isSecureContext === false) {
      onError && onError("Dictation needs a secure (https) connection to use the microphone.");
      return;
    }
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) return;
    const rec = new SR();
    rec.continuous = true;
    rec.interimResults = true;
    rec.lang = navigator.language || "en-US";
    let finalText = "";
    rec.onresult = (e) => {
      let interim = "";
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const t = e.results[i][0].transcript;
        if (e.results[i].isFinal) finalText += t + " ";
        else interim += t;
      }
      onResult(finalText, interim);
    };
    // Chrome (and Safari, worse) stop firing results after a stretch of silence and end the
    // session even with continuous=true — that reads as "it just stops working" if we don't
    // transparently restart it. Only genuine errors or an explicit user stop should end it for real.
    rec.onend = () => {
      if (stoppingRef.current) { stoppingRef.current = false; setListening(false); return; }
      try { rec.start(); } catch { setListening(false); }
    };
    rec.onerror = (e) => {
      const msgFn = ERROR_MESSAGES[e.error];
      if (msgFn) {
        stoppingRef.current = true; onError && onError(msgFn()); try { rec.stop(); } catch {}
        if (e.error === "not-allowed" || e.error === "service-not-allowed") watchForMicGrant();
      }
      // "no-speech"/"aborted" aren't real failures — onend's restart above handles them.
    };
    recRef.current = rec;
    try { rec.start(); setListening(true); }
    catch { onError && onError("Couldn't start dictation — try again."); }
  };

  const toggle = () => {
    if (listening) { stoppingRef.current = true; try { recRef.current?.stop(); } catch {} return; }
    start();
  };

  // Stop listening if the component using this unmounts mid-dictation (e.g. navigating away).
  useEffect(() => () => { stoppingRef.current = true; try { recRef.current?.stop(); } catch {} }, []);

  return { listening, supported, toggle };
}

// ============================================================
// AUTH / SIGN-UP
// ============================================================
// Reject weak or guessable passwords (too short, too common, or based on the name/email).
function validatePassword(pw, name, email) {
  if (!pw || pw.length < 8) return "Password must be at least 8 characters.";
  if (!/[a-zA-Z]/.test(pw) || !/[0-9]/.test(pw)) return "Use at least one letter and one number.";
  const lower = pw.toLowerCase();
  const COMMON = ["password", "password1", "password123", "12345678", "123456789", "1234567890", "123456", "qwerty", "qwerty123", "qwertyuiop", "111111", "000000", "abc123", "letmein", "iloveyou", "admin", "welcome", "monkey", "dragon", "football", "sunshine", "princess", "1q2w3e4r", "asdfghjkl", "passw0rd"];
  if (COMMON.includes(lower)) return "That password is too common — pick something harder to guess.";
  const nameParts = String(name || "").toLowerCase().split(/\s+/).filter(p => p.length >= 3);
  if (nameParts.some(p => lower.includes(p))) return "Your password shouldn't contain your name.";
  const local = String(email || "").toLowerCase().split("@")[0];
  if (local && local.length >= 3 && lower.includes(local)) return "Your password shouldn't contain your email.";
  return null;
}

function AuthScreen({ col, isDark, T, onSignUp, onSignIn, onResetPassword, initialMode, onBack }) {
  const [mode, setMode] = useState(initialMode === "signin" ? "signin" : "signup");   // "signup" | "signin" | "forgot"
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [err, setErr] = useState("");
  const [notice, setNotice] = useState(""); // good news (e.g. "check your email") — shown in green, not red
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false); // reset link emailed

  const validEmail = (e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e.trim());
  const go = (m) => { setErr(""); setNotice(""); setMode(m); setConfirm(""); setPassword(""); setSent(false); };

  const signup = async () => {
    setErr(""); setNotice("");
    if (!name.trim()) return setErr("Please enter your name.");
    if (!validEmail(email)) return setErr("Please enter a valid email address.");
    const pwErr = validatePassword(password, name, email);
    if (pwErr) return setErr(pwErr);
    if (password !== confirm) return setErr("Passwords don't match.");
    setBusy(true); const e = await onSignUp(name, email, password); setBusy(false);
    if (e && typeof e === "object") setNotice(e.info);
    else if (e) setErr(e);
  };
  const signin = async () => {
    setErr(""); setNotice("");
    if (!validEmail(email)) return setErr("Please enter a valid email address.");
    if (!password) return setErr("Please enter your password.");
    setBusy(true); const e = await onSignIn(email, password); setBusy(false); if (e) setErr(e);
  };
  const reset = async () => {
    setErr(""); setNotice("");
    if (!validEmail(email)) return setErr("Enter the email linked to your account.");
    setBusy(true); const e = await onResetPassword(email); setBusy(false);
    if (e) setErr(e); else setSent(true);
  };

  const Header = ({ title, sub }) => (
    <>
      <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 4 }}>
        <div style={{ width: 38, height: 38, borderRadius: 11, background: `linear-gradient(135deg, ${col.primary}, ${col.primary}aa)`, display: "flex", alignItems: "center", justifyContent: "center", color: "#fff", fontWeight: 800, fontSize: 18 }}>F</div>
        <div style={{ fontWeight: 800, fontSize: 20, color: T.text }}>F-Minus AI</div>
      </div>
      <div style={{ fontSize: 18, fontWeight: 800, color: T.text, marginTop: 18 }}>{title}</div>
      <div style={{ fontSize: 13, color: T.textMuted, marginTop: 4, marginBottom: 18, lineHeight: 1.5 }}>{sub}</div>
    </>
  );
  const label = { fontSize: 12, fontWeight: 600, color: T.textMuted };
  const wrap = { width: "100%", maxWidth: 400, background: T.surface, borderRadius: 24, padding: "34px 28px", boxShadow: isDark ? "0 24px 60px rgba(0,0,0,0.55)" : "0 24px 60px rgba(15,23,42,0.18)", border: `1px solid ${T.border}` };

  // ---- Forgot password (email reset link) ----
  if (mode === "forgot") {
    return (
      <div className="rise" style={wrap}>
        <Header title="Reset your password" sub={sent ? "We've emailed you a link to set a new password." : "Enter your email and we'll send you a link to reset your password."} />
        {sent ? (
          <div style={{ fontSize: 13, color: T.textMuted, lineHeight: 1.6, marginBottom: 6 }}>
            Check <strong style={{ color: T.text }}>{email.trim()}</strong> for a reset link. It may take a minute to arrive — don't forget to look in spam.
          </div>
        ) : (<>
          <label style={label}>Email</label>
          <Input T={T} type="email" value={email} onChange={e => setEmail(e.target.value)} placeholder="you@example.com" onKeyDown={e => e.key === "Enter" && reset()} style={{ width: "100%", marginTop: 5, marginBottom: 6 }} />
          {err && <div style={{ fontSize: 12, color: "#ef4444", marginBottom: 6 }}>{err}</div>}
          <Btn col={col} onClick={reset} style={{ width: "100%", padding: 12, marginTop: 10, fontSize: 15, opacity: busy ? 0.7 : 1 }}>{busy ? <>Sending<Dots /></> : "Send reset link"}</Btn>
        </>)}
        <div style={{ fontSize: 13, color: T.textMuted, marginTop: 16, textAlign: "center" }}>
          <button onClick={() => go("signin")} style={{ background: "none", border: "none", color: col.primary, cursor: "pointer", fontWeight: 700, fontSize: 13 }}>Back to sign in</button>
        </div>
      </div>
    );
  }

  const isSignup = mode === "signup";
  const onEnter = isSignup ? signup : signin;
  return (
    <div className="rise" style={wrap}>
      <Header title={isSignup ? "Create your account" : "Welcome back"} sub={isSignup ? "Set up your study account so we know your name and your progress is saved." : "Sign in to pick up right where you left off."} />

      {isSignup && (<>
        <label style={label}>Name</label>
        <Input T={T} value={name} onChange={e => setName(e.target.value)} placeholder="Your name" onKeyDown={e => e.key === "Enter" && onEnter()} style={{ width: "100%", marginTop: 5, marginBottom: 14 }} />
      </>)}

      <label style={label}>Email</label>
      <Input T={T} type="email" value={email} onChange={e => setEmail(e.target.value)} placeholder="you@example.com" onKeyDown={e => e.key === "Enter" && onEnter()} style={{ width: "100%", marginTop: 5, marginBottom: 14 }} />

      <label style={label}>Password</label>
      <Input T={T} type="password" value={password} onChange={e => setPassword(e.target.value)} placeholder={isSignup ? "At least 8 characters, with a number" : "Your password"} onKeyDown={e => e.key === "Enter" && onEnter()} style={{ width: "100%", marginTop: 5, marginBottom: isSignup ? 14 : 6 }} />

      {isSignup && (<>
        <label style={label}>Confirm password</label>
        <Input T={T} type="password" value={confirm} onChange={e => setConfirm(e.target.value)} placeholder="Re-enter your password" onKeyDown={e => e.key === "Enter" && onEnter()} style={{ width: "100%", marginTop: 5, marginBottom: 6 }} />
      </>)}

      {!isSignup && (
        <div style={{ textAlign: "right", marginBottom: 4 }}>
          <button onClick={() => go("forgot")} style={{ background: "none", border: "none", color: col.primary, cursor: "pointer", fontSize: 12, fontWeight: 600 }}>Forgot password?</button>
        </div>
      )}

      {err && <div style={{ fontSize: 12, color: "#ef4444", marginBottom: 6, marginTop: 4 }}>{err}</div>}
      {notice && <div style={{ fontSize: 12, color: "#16a34a", marginBottom: 6, marginTop: 4 }}>{notice}</div>}

      <Btn col={col} onClick={onEnter} style={{ width: "100%", padding: 12, marginTop: 10, fontSize: 15, opacity: busy ? 0.7 : 1 }}>
        {isSignup ? (busy ? <>Creating<Dots /></> : "Create account & start") : (busy ? <>Signing in<Dots /></> : "Sign in")}
      </Btn>

      <div style={{ fontSize: 13, color: T.textMuted, marginTop: 16, textAlign: "center" }}>
        {isSignup ? "Already have an account?" : "New here?"}{" "}
        <button onClick={() => go(isSignup ? "signin" : "signup")} style={{ background: "none", border: "none", color: col.primary, cursor: "pointer", fontWeight: 700, fontSize: 13 }}>
          {isSignup ? "Sign in" : "Create one"}
        </button>
      </div>
      <div style={{ fontSize: 11, color: T.textMuted, marginTop: 12, lineHeight: 1.5, textAlign: "center" }}>
        Your account and progress are saved to your F-Minus account and sync across devices.
      </div>
      {onBack && (
        <div style={{ textAlign: "center", marginTop: 14 }}>
          <button onClick={onBack} style={{ background: "none", border: "none", color: T.textMuted, cursor: "pointer", fontSize: 12, fontWeight: 600 }}>← Back to home</button>
        </div>
      )}
    </div>
  );
}

// A marketing "teaser" shown before the sign-in form the very first time someone
// lands on F-Minus (i.e. when there's no logged-in account). It sells what the app
// does, then hands off to <AuthScreen> via onGetStarted / onSignIn. Theme-aware:
// every colour is driven off the same `col` / `T` / `bg` tokens the rest of the app
// uses, threaded through CSS custom properties so the scoped <style> (hovers,
// keyframes, glows) tracks the active theme and accent without hard-coding either.
function LandingScreen({ col, isDark, T, bg, onGetStarted, onSignIn, mobile }) {
  const deep = col.deep || col.primary;
  const goTo = (id) => { const el = document.getElementById(id); if (el) el.scrollIntoView({ behavior: "smooth", block: "start" }); };
  // Live GoFundMe campaign — the Donate CTA opens it in a new tab.
  const DONATE_URL = "https://www.gofundme.com/f/fund-fminus-a-nonprofit-study-app-for-all";
  const wstroke = { fill: "none", stroke: "#fff", strokeWidth: 1.9, strokeLinecap: "round", strokeLinejoin: "round" };

  const features = [
    {
      title: "AI tutor on call",
      desc: "Stuck on something? Ask your built-in tutor. It explains concepts, checks your work, and turns any topic into practice.",
      icon: <svg width="22" height="22" viewBox="0 0 24 24" {...wstroke}><path d="M21 15a2 2 0 0 1-2 2H8l-4 4V5a2 2 0 0 1 2-2h13a2 2 0 0 1 2 2z"/><path d="M8 9h8M8 13h5"/></svg>,
    },
    {
      title: "Never miss a test",
      desc: "Add your tests and assignments to the calendar. F-Minus counts down the days and helps you plan your studying around them.",
      icon: <svg width="22" height="22" viewBox="0 0 24 24" {...wstroke}><rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/></svg>,
    },
    {
      title: "Flashcards, made fast",
      desc: "Build your own study sets or grab ready-made ones from Explore. Flip, quiz, and drill until it sticks.",
      icon: <svg width="22" height="22" viewBox="0 0 24 24" {...wstroke}><path d="M12 2 2 7l10 5 10-5-10-5z"/><path d="M2 17l10 5 10-5M2 12l10 5 10-5"/></svg>,
    },
    {
      title: "Notes & resource bin",
      desc: "Keep your notes and drop in files, links, and images so your whole study stash lives in one tidy place.",
      icon: <svg width="22" height="22" viewBox="0 0 24 24" {...wstroke}><path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><path d="M14 3v6h6M9 13h6M9 17h6"/></svg>,
    },
    {
      title: "Make it a habit",
      desc: "Earn XP, unlock badges, and build a daily streak that keeps you coming back — studying that actually feels rewarding.",
      icon: <svg width="22" height="22" viewBox="0 0 24 24" {...wstroke}><path d="M12 2c1.4 3.9 5 5.4 5 9.4a5 5 0 1 1-10 0c0-2.2 1-3.7 2.3-4.9.5 2.4 1.4 3.5 3.1 3.7C13.2 7.7 11.5 5.3 12 2z"/></svg>,
    },
    {
      title: "Your call, your way",
      desc: "Themes, dark mode, and a minimal layout let you set F-Minus up so studying feels like your space, not a chore.",
      icon: <svg width="22" height="22" viewBox="0 0 24 24" {...wstroke}><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.6 1.6 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.6 1.6 0 0 0-2.7 1.1V21a2 2 0 1 1-4 0v-.1A1.6 1.6 0 0 0 6.6 19l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1A1.6 1.6 0 0 0 3 12.6H3a2 2 0 1 1 0-4h.1A1.6 1.6 0 0 0 4.6 5.9l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.6 1.6 0 0 0 1.8.3H9a1.6 1.6 0 0 0 1-1.5V1a2 2 0 1 1 4 0v.1a1.6 1.6 0 0 0 2.7 1.1l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.6 1.6 0 0 0-.3 1.8V6a1.6 1.6 0 0 0 1.5 1H23a2 2 0 1 1 0 4h-.1a1.6 1.6 0 0 0-1.5 1z"/></svg>,
    },
  ];

  const steps = [
    { n: "1", title: "Create your free account", desc: "Sign up in seconds — no card, no download. Your progress saves automatically." },
    { n: "2", title: "Add tests & build study sets", desc: "Drop your tests on the calendar and make flashcard sets, or grab ready-made ones from Explore." },
    { n: "3", title: "Study daily, level up", desc: "Do quick sessions, ask the tutor when you're stuck, and keep your streak alive." },
  ];
  // The research behind why F-Minus is built the way it is. The first two are real,
  // independently citable learning-science findings (a skeptic can look them up); the
  // third is our own design rationale, honestly labeled as such rather than dressed up
  // as a cited statistic.
  const research = [
    { stat: "4.3×", label: "more retained with active recall than passive re-reading", cite: "Roediger & Karpicke (2006), \"The Power of Testing Memory\"" },
    { stat: "2 of 10", label: "study techniques earned the top \"high-utility\" rating — practice testing and spaced study, both built into F-Minus", cite: "Dunlosky et al. (2013), Psychological Science in the Public Interest" },
    { stat: "1 place", label: "your tutor, flashcards, calendar, and notes together — instead of the four or five apps students juggle to study", cite: "Why we built F-Minus this way" },
  ];

  // Real examples of what the AI Tutor can actually do when you just type it as a plain
  // request — these are the same action tags wired up in the real app (navigate, start a
  // study session, build a test, add a calendar event), not aspirational copy.
  const smartCommands = [
    { you: "Go to badges", ai: "Opened Badges for you.", tag: "Jumps to any page" },
    { you: "Quiz me on biology", ai: "Started a test for “Biology 101.”", tag: "Launches a real study session" },
    { you: "Make me a test on photosynthesis, 15 questions", ai: "Building your test on “photosynthesis” now.", tag: "Builds a brand-new test on the spot" },
    { you: "Add my chem final next Friday", ai: "Added “Chem Final” to your calendar.", tag: "Creates calendar events" },
  ];
  const moreCommands = [
    "“Open my green folder”",
    "“Undo that”",
    "“Change it to 20 questions”",
    "“Explain this” — while viewing any card",
    "“What should I study today?”",
  ];

  const flame = <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="#f97316" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round"><path d="M12 2c1.4 3.9 5 5.4 5 9.4a5 5 0 1 1-10 0c0-2.2 1-3.7 2.3-4.9.5 2.4 1.4 3.5 3.1 3.7C13.2 7.7 11.5 5.3 12 2z"/></svg>;
  const star  = <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke={col.primary} strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round"><path d="M12 3l2.6 5.6 6.1.6-4.6 4.1 1.3 6-5.4-3.1-5.4 3.1 1.3-6-4.6-4.1 6.1-.6L12 3z"/></svg>;

  // Theme + accent piped into the scoped stylesheet as custom properties.
  const vars = {
    "--lp-p": col.primary,
    "--lp-pd": deep,
    "--lp-surface": T.surface,
    "--lp-border": T.border,
    "--lp-text": T.text,
    "--lp-muted": T.textMuted,
    "--lp-glow": col.primary + (isDark ? "2e" : "24"),
    "--lp-grid": isDark ? "#ffffff0a" : "#0000000a",
    "--lp-navbg": isDark ? "rgba(14,15,17,0.62)" : "rgba(255,255,255,0.62)",
    "--lp-cardhi": isDark ? col.primary + "55" : col.primary + "66",
  };

  const iconTile = { width: 46, height: 46, borderRadius: 13, background: `linear-gradient(140deg, ${col.primary}, ${deep})`, display: "flex", alignItems: "center", justifyContent: "center", boxShadow: `0 8px 18px ${col.primary}33` };

  const css = `
    .lp-root { --lp-ease: cubic-bezier(.22,.61,.36,1); }
    .lp-root *, .lp-root *::before, .lp-root *::after { box-sizing: border-box; }
    @keyframes lpFade { from { opacity: 0; transform: translateY(22px); } to { opacity: 1; transform: translateY(0); } }
    @keyframes lpFloat { 0%,100% { transform: translate(0,0); } 50% { transform: translate(0,-26px); } }
    @keyframes lpFloat2 { 0%,100% { transform: translate(0,0); } 50% { transform: translate(0,24px); } }
    .lp-in { opacity: 0; animation: lpFade .8s var(--lp-ease) both; }
    .lp-glow { position: absolute; border-radius: 50%; filter: blur(70px); pointer-events: none; z-index: 0; }
    .lp-glow-a { animation: lpFloat 13s ease-in-out infinite; }
    .lp-glow-b { animation: lpFloat2 16s ease-in-out infinite; }
    .lp-nav { position: sticky; top: 0; z-index: 30; background: var(--lp-navbg); backdrop-filter: saturate(1.5) blur(14px); -webkit-backdrop-filter: saturate(1.5) blur(14px); border-bottom: 1px solid var(--lp-border); }
    .lp-cta { position: relative; border: none; cursor: pointer; color: #fff; font-weight: 700; background: linear-gradient(135deg, var(--lp-p), var(--lp-pd)); box-shadow: 0 10px 30px var(--lp-glow), inset 0 1px 0 rgba(255,255,255,.22); transition: transform .18s var(--lp-ease), box-shadow .25s ease, filter .18s ease; }
    .lp-cta:hover { transform: translateY(-2px); box-shadow: 0 16px 40px var(--lp-glow), inset 0 1px 0 rgba(255,255,255,.28); filter: brightness(1.04); }
    .lp-cta:active { transform: translateY(0); }
    .lp-ghost { background: var(--lp-surface); color: var(--lp-text); border: 1px solid var(--lp-border); cursor: pointer; font-weight: 700; transition: transform .18s var(--lp-ease), border-color .2s ease; }
    .lp-ghost:hover { transform: translateY(-2px); border-color: var(--lp-cardhi); }
    .lp-card { position: relative; background: var(--lp-surface); border: 1px solid var(--lp-border); border-radius: 20px; padding: 26px; transition: transform .28s var(--lp-ease), border-color .22s ease, box-shadow .28s ease; }
    .lp-card:hover { transform: translateY(-6px); border-color: var(--lp-cardhi); box-shadow: 0 22px 46px ${isDark ? "rgba(0,0,0,.4)" : "rgba(15,23,42,.12)"}; }
    .lp-chip { display: inline-flex; align-items: center; gap: 7px; padding: 6px 12px; border-radius: 999px; background: var(--lp-surface); border: 1px solid var(--lp-border); font-size: 13px; font-weight: 600; color: var(--lp-muted); }
    .lp-navlinks { display: flex; gap: 26px; }
    .lp-navlink { background: none; border: none; cursor: pointer; font-family: inherit; font-size: 14.5px; font-weight: 600; color: var(--lp-muted); padding: 6px 2px; transition: color .18s ease; }
    .lp-navlink:hover { color: var(--lp-p); }
    @media (max-width: 860px) { .lp-navlinks { display: none; } }
    /* On phones, drop the logo badge and Donate pill so the brand name and the
       Sign in / Sign up CTAs stop getting squeezed onto multiple lines. */
    @media (max-width: 560px) { .lp-brand-badge, .lp-donate-nav { display: none !important; } }
    .lp-faq { border: 1px solid var(--lp-border); border-radius: 16px; background: var(--lp-surface); overflow: hidden; }
    .lp-faq + .lp-faq { margin-top: 12px; }
    .lp-footlink { transition: color .18s ease; }
    .lp-footlink:hover { color: var(--lp-p) !important; }
    .lp-preview { animation: lpFloat 15s ease-in-out infinite; }
    @media (prefers-reduced-motion: reduce) {
      .lp-in, .lp-glow-a, .lp-glow-b, .lp-preview { animation: none !important; opacity: 1 !important; }
      .lp-cta, .lp-ghost, .lp-card { transition: none !important; }
    }
  `;

  const brandMark = (
    <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
      <div className="lp-brand-badge" style={{ width: 34, height: 34, borderRadius: 10, background: `linear-gradient(135deg, ${col.primary}, ${deep})`, display: "flex", alignItems: "center", justifyContent: "center", color: "#fff", fontWeight: 800, fontSize: 17, boxShadow: `0 6px 16px ${col.primary}44` }}>F</div>
      <div style={{ fontWeight: 800, fontSize: 18, color: T.text, letterSpacing: "-0.01em", whiteSpace: "nowrap" }}>F-Minus AI</div>
    </div>
  );

  return (
    <div className="lp-root" style={{ ...vars, minHeight: "100vh", width: "100%", background: bg, color: T.text, overflowX: "hidden", overflowY: "auto", fontFamily: "'Inter', system-ui, sans-serif", position: "relative" }}>
      <style>{css}</style>

      {/* ambient background: two brand glows over a faint grid */}
      <div className="lp-glow lp-glow-a" style={{ top: -120, left: "-8%", width: 420, height: 420, background: col.primary, opacity: isDark ? 0.28 : 0.16 }} />
      <div className="lp-glow lp-glow-b" style={{ top: 220, right: "-10%", width: 460, height: 460, background: deep, opacity: isDark ? 0.24 : 0.13 }} />
      <div style={{ position: "absolute", inset: 0, backgroundImage: "radial-gradient(var(--lp-grid) 1px, transparent 1px)", backgroundSize: "26px 26px", maskImage: "radial-gradient(ellipse 80% 55% at 50% 20%, #000 40%, transparent 100%)", WebkitMaskImage: "radial-gradient(ellipse 80% 55% at 50% 20%, #000 40%, transparent 100%)", pointerEvents: "none", zIndex: 0 }} />

      <div style={{ position: "relative", zIndex: 1 }}>
        {/* nav — logo left, section links center, sign in / sign up right */}
        <div className="lp-nav">
          <div style={{ display: "flex", alignItems: "center", gap: 16, padding: "14px clamp(16px, 4vw, 44px)" }}>
            {brandMark}
            <nav className="lp-navlinks" style={{ flex: 1, justifyContent: "center" }}>
              <button className="lp-navlink" onClick={() => goTo("mission")}>Mission</button>
              <button className="lp-navlink" onClick={() => goTo("features")}>Features</button>
              <button className="lp-navlink" onClick={() => goTo("how")}>How it works</button>
              <button className="lp-navlink" onClick={() => goTo("smart")}>Smart Tutor</button>
              <button className="lp-navlink" onClick={() => goTo("team")}>Team</button>
              <a className="lp-navlink" href="/faq" style={{ textDecoration: "none" }}>FAQ</a>
            </nav>
            <div style={{ display: "flex", alignItems: "center", gap: 8, marginLeft: "auto" }}>
              <button onClick={() => goTo("donate")} className="lp-ghost lp-donate-nav" style={{ display: "inline-flex", alignItems: "center", gap: 6, padding: "9px 16px", borderRadius: 10, fontSize: 14, color: "#e11d48", borderColor: isDark ? "#e11d4855" : "#fecdd3" }}>
                <svg width="14" height="14" viewBox="0 0 24 24" fill="#e11d48" stroke="none"><path d="M12 21s-6.7-4.35-9.3-8.1C.9 10.1 1.6 6.3 4.9 5 7 4.15 9.2 5 12 7.8 14.8 5 17 4.15 19.1 5c3.3 1.3 4 5.1 2.2 7.9C18.7 16.65 12 21 12 21z"/></svg>
                Donate
              </button>
              <button onClick={onSignIn} className="lp-ghost" style={{ padding: "9px 18px", borderRadius: 10, fontSize: 14 }}>Sign in</button>
              <button onClick={onGetStarted} className="lp-cta" style={{ padding: "9px 18px", borderRadius: 10, fontSize: 14 }}>Sign up</button>
            </div>
          </div>
        </div>

        {/* hero */}
        <div style={{ textAlign: "center", padding: "clamp(48px, 9vw, 96px) clamp(16px, 5vw, 48px) 8px", maxWidth: 840, margin: "0 auto" }}>
          <div className="lp-in" style={{ display: "inline-flex", alignItems: "center", gap: 8, padding: "6px 8px 6px 14px", borderRadius: 999, background: isDark ? col.primary + "1c" : col.light, color: isDark ? col.primary : deep, fontSize: 12.5, fontWeight: 700, letterSpacing: "0.04em", textTransform: "uppercase", marginBottom: 26, border: `1px solid ${isDark ? col.primary + "33" : "transparent"}` }}>
            Built on learning science
            <span style={{ fontSize: 11, background: col.primary, color: "#fff", borderRadius: 999, padding: "2px 8px", letterSpacing: 0 }}>Free</span>
          </div>
          <h1 className="lp-in" style={{ fontSize: "clamp(38px, 7vw, 66px)", fontWeight: 800, lineHeight: 1.04, margin: 0, letterSpacing: "-0.03em", textWrap: "balance", animationDelay: ".05s" }}>
            Everything you need to{" "}
            <span style={{ background: `linear-gradient(115deg, ${col.primary}, ${deep})`, WebkitBackgroundClip: "text", backgroundClip: "text", WebkitTextFillColor: "transparent" }}>actually learn</span>
          </h1>
          <p className="lp-in" style={{ fontSize: "clamp(16px, 2.4vw, 20px)", color: T.textMuted, lineHeight: 1.55, maxWidth: 600, margin: "24px auto 0", textWrap: "balance", animationDelay: ".12s" }}>
            {mobile
              ? "Your tutor, calendar, flashcards, and notes in one connected place — built around active recall, the study method shown to boost retention."
              : "Your tutor, calendar, flashcards, and notes in one connected place — built around active recall, the retrieval-practice method research shows can boost retention up to 4.3× over passive re-reading."}
          </p>
          <div className="lp-in" style={{ display: "flex", gap: 12, justifyContent: "center", flexWrap: "wrap", marginTop: 36, animationDelay: ".19s" }}>
            <button onClick={onGetStarted} className="lp-cta" style={{ padding: "14px 28px", borderRadius: 13, fontSize: 15.5 }}>Get started — it's free</button>
            <button onClick={onSignIn} className="lp-ghost" style={{ padding: "14px 26px", borderRadius: 13, fontSize: 15.5 }}>I already have an account</button>
          </div>
          <div className="lp-in" style={{ display: "flex", gap: 10, justifyContent: "center", flexWrap: "wrap", marginTop: 48, animationDelay: ".26s" }}>
            <span className="lp-chip">{star} 6 study tools, one app</span>
            <span className="lp-chip">{flame} Streaks &amp; XP</span>
            <span className="lp-chip">Syncs across devices</span>
          </div>
        </div>

        {/* floating product preview */}
        <div className="lp-in" style={{ maxWidth: 760, margin: "clamp(36px, 6vw, 64px) auto 0", padding: "0 clamp(16px, 5vw, 48px)", animationDelay: ".34s" }}>
          <div className="lp-preview" style={{ background: T.surface, border: `1px solid ${T.border}`, borderRadius: 22, overflow: "hidden", boxShadow: `0 40px 90px ${isDark ? "rgba(0,0,0,.55)" : "rgba(15,23,42,.20)"}, 0 0 0 1px ${col.primary}12` }}>
            {/* window bar */}
            <div style={{ display: "flex", alignItems: "center", gap: 7, padding: "12px 16px", borderBottom: `1px solid ${T.border}`, background: isDark ? "#ffffff08" : "#00000004" }}>
              <span style={{ width: 11, height: 11, borderRadius: "50%", background: "#ff5f57" }} />
              <span style={{ width: 11, height: 11, borderRadius: "50%", background: "#febc2e" }} />
              <span style={{ width: 11, height: 11, borderRadius: "50%", background: "#28c840" }} />
              <span style={{ marginLeft: 10, fontSize: 12, color: T.textMuted, fontWeight: 600 }}>F-Minus AI · Home</span>
            </div>
            {/* window body — real screenshot of the app home screen */}
            <img
              src="/landing-preview.png"
              alt="The F-Minus AI home screen: a welcome banner with a study streak, quick activities for flashcards, tutor, calendar, and the resource bin, a Quick 5 practice burst, and your study sets."
              loading="lazy"
              decoding="async"
              width={1920}
              height={931}
              style={{ display: "block", width: "100%", height: "auto" }}
            />
          </div>
        </div>

        {/* research strip — why it's built this way, not just what it does */}
        <div style={{ maxWidth: 1040, margin: "0 auto", padding: "clamp(48px, 8vw, 84px) clamp(16px, 5vw, 48px) 0" }}>
          <div style={{ textAlign: "center", marginBottom: 34 }}>
            <div style={{ fontSize: 12.5, fontWeight: 700, letterSpacing: "0.06em", textTransform: "uppercase", color: col.primary, marginBottom: 12 }}>Why we built it this way</div>
            <h2 style={{ fontSize: "clamp(24px, 4vw, 34px)", fontWeight: 800, letterSpacing: "-0.02em", margin: 0, textWrap: "balance" }}>Grounded in how memory actually works</h2>
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(230px, 1fr))", gap: 18 }}>
            {research.map((r, i) => (
              <div key={i} className="lp-card" style={{ textAlign: "center" }}>
                <div style={{ fontSize: "clamp(30px, 5vw, 40px)", fontWeight: 800, letterSpacing: "-0.02em", background: `linear-gradient(115deg, ${col.primary}, ${deep})`, WebkitBackgroundClip: "text", backgroundClip: "text", WebkitTextFillColor: "transparent" }}>{r.stat}</div>
                <div style={{ fontSize: 14.5, color: T.text, lineHeight: 1.5, margin: "8px 0 10px", fontWeight: 600 }}>{r.label}</div>
                <div style={{ fontSize: 12, color: T.textMuted, lineHeight: 1.4 }}>{r.cite}</div>
              </div>
            ))}
          </div>
        </div>

        {/* mission */}
        <div id="mission" style={{ maxWidth: 780, margin: "0 auto", padding: "clamp(48px, 8vw, 84px) clamp(16px, 5vw, 48px) 0", textAlign: "center", scrollMarginTop: 80 }}>
          <div style={{ fontSize: 12.5, fontWeight: 700, letterSpacing: "0.06em", textTransform: "uppercase", color: col.primary, marginBottom: 12 }}>Our mission</div>
          <h2 style={{ fontSize: "clamp(24px, 4vw, 34px)", fontWeight: 800, letterSpacing: "-0.02em", margin: 0, textWrap: "balance" }}>Great studying shouldn't cost anything</h2>
          <p style={{ fontSize: 15.5, color: T.textMuted, lineHeight: 1.65, maxWidth: 620, margin: "18px auto 0", textWrap: "balance" }}>
            {mobile
              ? "F-Minus AI is a nonprofit built entirely by students, around the study problems we've lived ourselves. It's free, and it's staying that way — because effective, AI-enhanced studying should be within reach of every student, everywhere."
              : "F-Minus AI is a nonprofit, built entirely by students — so every pain point we've designed around is one we've actually lived: the scattered notes, the tools that don't talk to each other, the studying that doesn't stick. It's free, and it's staying that way, because a better way to learn shouldn't be locked behind a paywall. Our goal is to put genuinely effective, AI-enhanced studying in reach of every student, everywhere — not just the ones who can pay for it."}
          </p>
        </div>

        {/* how it works */}
        <div id="how" style={{ maxWidth: 1040, margin: "0 auto", padding: "clamp(48px, 8vw, 88px) clamp(16px, 5vw, 48px) 8px", scrollMarginTop: 80 }}>
          <div style={{ textAlign: "center", marginBottom: 40 }}>
            <div style={{ fontSize: 12.5, fontWeight: 700, letterSpacing: "0.06em", textTransform: "uppercase", color: col.primary, marginBottom: 12 }}>How it works</div>
            <h2 style={{ fontSize: "clamp(26px, 4.5vw, 38px)", fontWeight: 800, letterSpacing: "-0.02em", margin: 0, textWrap: "balance" }}>Up and running in three steps</h2>
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(240px, 1fr))", gap: 18 }}>
            {steps.map((s, i) => (
              <div key={i} style={{ position: "relative", background: T.surface, border: `1px solid ${T.border}`, borderRadius: 20, padding: 26 }}>
                <div style={{ width: 40, height: 40, borderRadius: "50%", display: "flex", alignItems: "center", justifyContent: "center", fontWeight: 800, fontSize: 17, color: "#fff", background: `linear-gradient(140deg, ${col.primary}, ${deep})`, boxShadow: `0 8px 18px ${col.primary}33`, marginBottom: 16 }}>{s.n}</div>
                <div style={{ fontWeight: 800, fontSize: 17, marginBottom: 7 }}>{s.title}</div>
                <div style={{ fontSize: 14.5, color: T.textMuted, lineHeight: 1.55 }}>{s.desc}</div>
              </div>
            ))}
          </div>
        </div>

        {/* features */}
        <div id="features" style={{ maxWidth: 1040, margin: "0 auto", padding: "clamp(48px, 8vw, 88px) clamp(16px, 5vw, 48px) 40px", scrollMarginTop: 80 }}>
          <div style={{ textAlign: "center", marginBottom: 40 }}>
            <div style={{ fontSize: 12.5, fontWeight: 700, letterSpacing: "0.06em", textTransform: "uppercase", color: col.primary, marginBottom: 12 }}>What's inside</div>
            <h2 style={{ fontSize: "clamp(26px, 4.5vw, 38px)", fontWeight: 800, letterSpacing: "-0.02em", margin: 0, textWrap: "balance" }}>Six tools that work together</h2>
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(270px, 1fr))", gap: 18 }}>
            {features.map((f, i) => (
              <div key={i} className="lp-card">
                <div style={iconTile}>{f.icon}</div>
                <div style={{ fontWeight: 800, fontSize: 18, margin: "18px 0 8px" }}>{f.title}</div>
                <div style={{ fontSize: 14.5, color: T.textMuted, lineHeight: 1.55 }}>{f.desc}</div>
              </div>
            ))}
          </div>
        </div>

        {/* smart tutor — real action examples, shown up front since none of this is covered
            once you're actually in the app (the first-run tour was pulled). */}
        <div id="smart" style={{ maxWidth: 1040, margin: "0 auto", padding: "clamp(48px, 8vw, 88px) clamp(16px, 5vw, 48px) 8px", scrollMarginTop: 80 }}>
          <div style={{ textAlign: "center", marginBottom: 40 }}>
            <div style={{ fontSize: 12.5, fontWeight: 700, letterSpacing: "0.06em", textTransform: "uppercase", color: col.primary, marginBottom: 12 }}>Just ask</div>
            <h2 style={{ fontSize: "clamp(26px, 4.5vw, 38px)", fontWeight: 800, letterSpacing: "-0.02em", margin: 0, textWrap: "balance" }}>Your Tutor doesn't just chat — it acts</h2>
            <p style={{ fontSize: 15.5, color: T.textMuted, maxWidth: 560, margin: "14px auto 0", lineHeight: 1.6, textWrap: "balance" }}>
              Type it like you'd say it to a friend. The Tutor can jump to any page, launch a study session, build a brand-new test, add to your calendar, or undo its last move — no menus required.
            </p>
          </div>

          <div style={{ maxWidth: 620, margin: "0 auto" }}>
            <div style={{ background: T.surface, border: `1px solid ${T.border}`, borderRadius: 22, overflow: "hidden", boxShadow: `0 30px 70px ${isDark ? "rgba(0,0,0,.45)" : "rgba(15,23,42,.14)"}` }}>
              <div style={{ display: "flex", alignItems: "center", gap: 7, padding: "12px 16px", borderBottom: `1px solid ${T.border}`, background: isDark ? "#ffffff08" : "#00000004" }}>
                <span style={{ width: 11, height: 11, borderRadius: "50%", background: "#ff5f57" }} />
                <span style={{ width: 11, height: 11, borderRadius: "50%", background: "#febc2e" }} />
                <span style={{ width: 11, height: 11, borderRadius: "50%", background: "#28c840" }} />
                <span style={{ marginLeft: 10, fontSize: 12, color: T.textMuted, fontWeight: 600 }}>Tutor</span>
              </div>
              <div style={{ padding: "clamp(18px, 4vw, 26px)", display: "flex", flexDirection: "column", gap: 20 }}>
                {smartCommands.map((c, i) => (
                  <div key={i}>
                    <div style={{ display: "flex", justifyContent: "flex-end", marginBottom: 8 }}>
                      <div style={{ background: `linear-gradient(135deg, ${col.primary}, ${deep})`, color: "#fff", padding: "9px 15px", borderRadius: "14px 14px 3px 14px", fontSize: 13.5, fontWeight: 600, maxWidth: "80%", textAlign: "right" }}>{c.you}</div>
                    </div>
                    <div style={{ display: "flex", justifyContent: "flex-start", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <div style={{ background: isDark ? "#ffffff0d" : "#00000006", color: T.text, padding: "9px 15px", borderRadius: "14px 14px 14px 3px", fontSize: 13.5, maxWidth: "80%" }}>{c.ai}</div>
                      <span style={{ fontSize: 11, fontWeight: 700, color: col.primary, background: isDark ? col.primary + "1c" : col.light, padding: "3px 9px", borderRadius: 999, whiteSpace: "nowrap" }}>{c.tag}</span>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>

          <div style={{ display: "flex", gap: 8, justifyContent: "center", flexWrap: "wrap", marginTop: 26, maxWidth: 780, marginLeft: "auto", marginRight: "auto" }}>
            {moreCommands.map((m, i) => (
              <span key={i} className="lp-chip" style={{ fontStyle: "italic" }}>{m}</span>
            ))}
          </div>
        </div>

        {/* team */}
        <div id="team" style={{ maxWidth: 760, margin: "0 auto", padding: "clamp(48px, 8vw, 84px) clamp(16px, 5vw, 48px) 0", textAlign: "center", scrollMarginTop: 80 }}>
          <div style={{ fontSize: 12.5, fontWeight: 700, letterSpacing: "0.06em", textTransform: "uppercase", color: col.primary, marginBottom: 12 }}>Team</div>
          <h2 style={{ fontSize: "clamp(24px, 4vw, 34px)", fontWeight: 800, letterSpacing: "-0.02em", margin: 0, textWrap: "balance" }}>Meet the co-founders</h2>
          <p style={{ fontSize: 15.5, lineHeight: 1.7, color: T.textMuted, margin: "16px auto 0", maxWidth: 620, textWrap: "pretty" }}>
            <strong style={{ color: T.text, fontWeight: 700 }}>F-Minus was built by William Hu, Jai Rajwat, and Ava</strong> — William and Jai were just 13, coding through the summer before 8th grade, with Ava, 15, in the mix. They'd lived the scattered-notes, nothing-sticks version of studying themselves, so they set out to build the tool they wished they'd had: genuinely effective, actually connected, and free for everyone. Their goal is simple — help millions of students around the world learn better, wherever they are. ❤️
          </p>
        </div>

        {/* donate */}
        <div id="donate" style={{ maxWidth: 780, margin: "0 auto", padding: "clamp(48px, 8vw, 84px) clamp(16px, 5vw, 48px) 0", scrollMarginTop: 80 }}>
          <div style={{ position: "relative", overflow: "hidden", borderRadius: 24, padding: "clamp(32px, 6vw, 48px)", textAlign: "center", background: T.surface, border: `1px solid ${T.border}` }}>
            <div style={{ width: 52, height: 52, borderRadius: 15, margin: "0 auto 18px", display: "flex", alignItems: "center", justifyContent: "center", background: isDark ? "#e11d4822" : "#fff1f2" }}>
              <svg width="26" height="26" viewBox="0 0 24 24" fill="#e11d48" stroke="none"><path d="M12 21s-6.7-4.35-9.3-8.1C.9 10.1 1.6 6.3 4.9 5 7 4.15 9.2 5 12 7.8 14.8 5 17 4.15 19.1 5c3.3 1.3 4 5.1 2.2 7.9C18.7 16.65 12 21 12 21z"/></svg>
            </div>
            <div style={{ fontSize: "clamp(22px, 4vw, 30px)", fontWeight: 800, letterSpacing: "-0.02em", textWrap: "balance" }}>Help keep F-Minus free for every student</div>
            <p style={{ fontSize: 15, color: T.textMuted, lineHeight: 1.6, maxWidth: 560, margin: "14px auto 0", textWrap: "balance" }}>
              As a nonprofit, F-Minus runs on donations, not tuition or ads. Every contribution goes toward the AI and hosting costs that keep the tutor, flashcards, and every other tool free — and toward reaching more students who need them, in more places around the world.
            </p>
            <div style={{ marginTop: 24 }}>
              <a
                href={DONATE_URL}
                target="_blank"
                rel="noopener noreferrer"
                className="lp-cta"
                style={{ display: "inline-block", padding: "13px 28px", borderRadius: 12, fontSize: 15, textDecoration: "none" }}
              >
                Donate on GoFundMe
              </a>
              <div style={{ fontSize: 13, color: T.textMuted, marginTop: 12 }}>
                Secured by GoFundMe — opens in a new tab.
              </div>
            </div>
          </div>
        </div>

        {/* closing CTA */}
        <div style={{ maxWidth: 1040, margin: "0 auto", padding: "0 clamp(16px, 5vw, 48px) 40px" }}>
          <div style={{ position: "relative", overflow: "hidden", marginTop: 56, borderRadius: 26, padding: "clamp(40px, 7vw, 68px) 24px", textAlign: "center", background: `linear-gradient(135deg, ${col.primary}, ${deep})`, boxShadow: `0 30px 70px ${col.primary}3a` }}>
            <div style={{ position: "absolute", top: -80, right: -40, width: 260, height: 260, borderRadius: "50%", background: "#ffffff", opacity: 0.12, filter: "blur(20px)", pointerEvents: "none" }} />
            <div style={{ position: "relative" }}>
              <div style={{ fontSize: "clamp(24px, 4.5vw, 34px)", fontWeight: 800, color: "#fff", letterSpacing: "-0.02em", textWrap: "balance" }}>Ready to raise your grade?</div>
              <div style={{ fontSize: 15.5, color: "rgba(255,255,255,0.9)", marginTop: 10, marginBottom: 26 }}>Create a free account — your progress saves and syncs across devices.</div>
              <button onClick={onGetStarted} style={{ padding: "14px 30px", borderRadius: 13, background: "#fff", color: deep, border: "none", cursor: "pointer", fontWeight: 800, fontSize: 15.5, boxShadow: "0 10px 30px rgba(0,0,0,0.18)" }}>Get started — it's free</button>
            </div>
          </div>
        </div>

        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 16, flexWrap: "wrap", maxWidth: 1040, margin: "0 auto", padding: "22px clamp(16px, 5vw, 48px) 44px", borderTop: `1px solid ${T.border}`, fontSize: 12.5, color: T.textMuted }}>
          {brandMark}
          <nav style={{ display: "flex", alignItems: "center", gap: 18, flexWrap: "wrap" }}>
            {[
              { label: "FAQ", href: "/faq" },
              { label: "Privacy", href: "/privacy" },
              { label: "Terms", href: "/terms" },
              { label: "Contact", href: `mailto:${CONTACT_EMAIL}` },
              { label: "GitHub", href: GITHUB_URL },
            ].map((l) => (
              <a
                key={l.label}
                href={l.href}
                {...(l.href.startsWith("http") ? { target: "_blank", rel: "noopener noreferrer" } : {})}
                className="lp-footlink"
                style={{ color: T.textMuted, textDecoration: "none" }}
              >
                {l.label}
              </a>
            ))}
          </nav>
          <span>© {new Date().getFullYear()} F-Minus AI · Made for students</span>
        </div>
      </div>
    </div>
  );
}

// ============================================================
// MAIN APP
// ============================================================
export default function FMinusAI() {
  const [page, setPage] = useState("home");
  const [sets, setSets] = useState(INITIAL_SETS);
  // Folders are user-defined labels for sorting sets (by subject or however they like) —
  // kept as their own list so a folder can exist (and be renamed) even with zero sets in it.
  const [folders, setFolders] = useState([]);
  const [folderColors, setFolderColors] = useState({}); // { folderName: "#hex" } — absent = default neutral
  // Upcoming-test event ids the student has already acknowledged in the Tutor's heads-up
  // banner — once dismissed, that test stops being surfaced there (and the AI stops being
  // told to bring it up), instead of the old behavior of the AI re-nagging about it in chat.
  const [dismissedTestReminders, setDismissedTestReminders] = useState([]);
  // Set when the Tutor is asked to open a folder ("open the green folder") — the Library
  // reads and clears this once, so it can jump straight to (and expand) that folder.
  const [openFolderRequest, setOpenFolderRequest] = useState(null);
  // Same pattern, for Notes — set right after a note is generated (from the Resource Bin) so
  // landing on the Notes page also expands the folder that note was filed into, instead of
  // just dropping the student on the flat, unscoped list.
  const [openNotesFolderRequest, setOpenNotesFolderRequest] = useState(null);
  // Set when something outside the Calendar page (e.g. the Home "next test" card) wants
  // clicking an event to actually land on that event's day, not just the calendar's default
  // (today's) month — the Calendar reads and clears this once, same pattern as openFolderRequest.
  const [calendarFocusDate, setCalendarFocusDate] = useState(null);
  // The single most recent Tutor-driven action, kept just long enough to undo it — typing
  // "undo" in the chat reverses whichever of the four actions below fired last.
  const [lastTutorAction, setLastTutorAction] = useState(null);
  // Lifetime counters that exist purely to back badges too infrequent to derive from a single
  // live total — appended/incremented at the moment the underlying action happens.
  const [studiedSetIds, setStudiedSetIds] = useState([]); // every set id ever opened for a study session — Bookworm
  const [perfectQuizCount, setPerfectQuizCount] = useState(0); // total 100% Test scores — Flawless
  const [sessionsCompleted, setSessionsCompleted] = useState(0); // total finished Tests/Matches — Focused, Marathoner
  const [binFiles, setBinFiles] = useState([]);
  const [testEvents, setTestEvents] = useState([
    { id: "e1", title: "Biology Midterm", date: localDateStr(new Date(Date.now() + 5 * 86400000)), color: "#4ade80" },
    { id: "e2", title: "Algebra Quiz",    date: localDateStr(new Date(Date.now() + 12 * 86400000)), color: "#60a5fa" },
  ]);
  const [notes, setNotes] = useState([]);
  const [xp, setXp] = useState(120);
  // One entry per calendar day the student has been active: { date: "YYYY-MM-DD", xp }.
  // Today's entry is kept live (rewritten in place as xp changes below); every earlier day's
  // entry is frozen the moment the day turns over, since nothing after that touches it —
  // that's what actually makes it a real day-by-day history instead of just today's total.
  const [xpHistory, setXpHistory] = useState([]);
  const [streak, setStreak] = useState(0);
  const [streakFreezes, setStreakFreezes] = useState(0);
  const [lastActiveDate, setLastActiveDate] = useState(null);
  const [claimedStreakMilestones, setClaimedStreakMilestones] = useState([]);
  const [streakModalOpen, setStreakModalOpen] = useState(false);
  const [quickSearchOpen, setQuickSearchOpen] = useState(false);
  useEffect(() => {
    const onKey = (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") { e.preventDefault(); setQuickSearchOpen(o => !o); }
      if (e.key === "Escape") setQuickSearchOpen(false);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);
  const [earnedBadges, setEarnedBadges] = useState(["b1", "b8"]);
  const [badgeEarnedDates, setBadgeEarnedDates] = useState({}); // badgeId -> date string, for the flip-to-see-date view
  const [notifications, setNotifications] = useState([]); // persistent — the bell dropdown; only cleared by hand
  const [toasts, setToasts] = useState([]); // ephemeral — the pop-up in the corner, auto-dismisses
  const [badgePopup, setBadgePopup] = useState(null);
  const [theme, setTheme] = useState("teal");
  const [bgKey, setBgKey] = useState("cream");
  const [minimalMode, setMinimalMode] = useState(false); // Notion-style flat mode — reversible, see MINIMAL_T
  const [markColorLabels, setMarkColorLabels] = useState({}); // { "#fbbf24": "Definitions", ... } — a color code for file annotations
  const [soundOn, setSoundOn] = useState(true);
  const [latexMath, setLatexMath] = useState(true); // render math as real typeset LaTeX via KaTeX; see LatexModeContext
  const [language, setLanguage] = useState("English");
  const [avatar, setAvatar] = useState("bob");
  const [userName, setUserName] = useState("Student");
  const [activeSet, setActiveSet] = useState(null);
  const [editingSetId, setEditingSetId] = useState(null); // set id being edited via Create Set page, or null when creating new
  const [studyMode, setStudyMode] = useState(null);
  // Which page the "Back" button in a study session returns to. Defaults to the Library ("Sets"),
  // but a session started from Notes (via Generate Terms) sends the student back to Notes instead.
  // navigate() resets this to "library" whenever the student lands on any non-study page, so a
  // stale "notes" can't leak into a later session launched from somewhere else.
  const [studyReturnTo, setStudyReturnTo] = useState("library");
  // Whatever the current flashcard/question actually says, reported live by whichever study
  // mode is active — so the Tutor can see exactly what's on screen without the student having
  // to explain it, just by asking a plain question in the panel while still on the page.
  const [currentCardContext, setCurrentCardContext] = useState(null);
  // Bumped every time the Tutor is asked to flip the current flashcard — FlashcardMode watches
  // this and flips in response. A plain counter rather than a boolean so two "flip it" requests
  // in a row (each toggling front→back→front) both register as real changes, not a no-op repeat
  // of the same value.
  const [flipCardSignal, setFlipCardSignal] = useState(0);
  const flipCardFromTutor = () => setFlipCardSignal(n => n + 1);
  const [sidebarHovered, setSidebarHovered] = useState(false);
  // Mobile / touch layout: the hover-to-expand rail is meaningless without a mouse,
  // so on narrow screens the sidebar becomes a slide-out drawer toggled by a hamburger,
  // and the header sheds its gamification chrome so it can't overflow a phone width.
  const [isMobile, setIsMobile] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  useEffect(() => {
    if (typeof window === "undefined") return;
    const mq = window.matchMedia("(max-width: 700px)");
    const apply = () => setIsMobile(mq.matches);
    apply();
    mq.addEventListener("change", apply);
    return () => mq.removeEventListener("change", apply);
  }, []);
  // Never leave the drawer open once we're back on a wide screen.
  useEffect(() => { if (!isMobile) setMobileNavOpen(false); }, [isMobile]);
  // A third device class between phone and mouse-driven desktop: a tablet (iPad and
  // similar) is wide enough that the phone's slide-out drawer would waste space, but —
  // same root problem as the phone comment above — a touchscreen has no hover, so the
  // desktop rail's hover-to-expand would leave the sidebar stuck collapsed to bare icons
  // with no way to ever reveal labels. Detected by capability (no hover + coarse pointer),
  // not a width range, so it still matches an iPad turned to landscape at a laptop-like
  // width. The header/homescreen/floating-panel simplifications above are about narrow
  // WIDTH specifically (phone), so a tablet — which has the room — keeps those as-is;
  // only the sidebar's interaction model needs a touch-specific fix.
  const [isTablet, setIsTablet] = useState(false);
  useEffect(() => {
    if (typeof window === "undefined") return;
    const mq = window.matchMedia("(hover: none) and (pointer: coarse)");
    const apply = () => setIsTablet(mq.matches && !isMobile);
    apply();
    mq.addEventListener("change", apply);
    return () => mq.removeEventListener("change", apply);
  }, [isMobile]);
  // Without this, dropping a file anywhere the current page doesn't specifically handle it
  // (blank space, a spot outside a page's own upload zone) falls through to the browser's
  // native default: it navigates away and just displays the raw file. This blanket
  // preventDefault stops that everywhere, so a page's own onDrop handler is always what
  // decides what happens — never the browser.
  useEffect(() => {
    const stop = (e) => e.preventDefault();
    window.addEventListener("dragover", stop);
    window.addEventListener("drop", stop);
    return () => { window.removeEventListener("dragover", stop); window.removeEventListener("drop", stop); };
  }, []);
  // Multiple chat threads with Tutor, like ChatGPT/Claude's chat history —
  // `tutorChats` holds them all, `activeTutorChatId` picks which one is currently shown.
  const [tutorChats, setTutorChats] = useState([
    { id: "c-initial", messages: [{ role: "ai", text: `Hi! How can I help you with your studying, Student?` }] },
  ]);
  const [activeTutorChatId, setActiveTutorChatId] = useState("c-initial");
  const activeTutorMessages = (tutorChats.find(c => c.id === activeTutorChatId) || tutorChats[0]).messages;
  const setActiveTutorMessages = (updater) => {
    setTutorChats(prev => prev.map(c => c.id === activeTutorChatId
      ? { ...c, messages: typeof updater === "function" ? updater(c.messages) : updater }
      : c));
  };
  const freshTutorChat = () => ({ id: "c" + Date.now(), messages: [{ role: "ai", text: `Hi! How can I help you with your studying, ${userName || "there"}?` }] });
  const newTutorChat = () => {
    const chat = freshTutorChat();
    setTutorChats(prev => [chat, ...prev]);
    setActiveTutorChatId(chat.id);
  };
  const deleteTutorChat = (id) => {
    const remaining = tutorChats.filter(c => c.id !== id);
    if (!remaining.length) {
      const chat = freshTutorChat();
      setTutorChats([chat]);
      setActiveTutorChatId(chat.id);
    } else {
      setTutorChats(remaining);
      if (activeTutorChatId === id) setActiveTutorChatId(remaining[0].id);
    }
  };
  // Wipes every chat at once, down to a single fresh one — same landing spot as deleting the
  // last chat individually, which is exactly the plain "just clicked New chat" screen rather
  // than some separate empty-history state.
  const deleteAllTutorChats = () => {
    const chat = freshTutorChat();
    setTutorChats([chat]);
    setActiveTutorChatId(chat.id);
  };
  // A custom name overrides the auto-derived "first message" title shown in the chat list.
  const renameTutorChat = (id, name) => {
    setTutorChats(prev => prev.map(c => c.id === id ? { ...c, name: name.trim() || null } : c));
  };
  const [tutorPrompt, setTutorPrompt] = useState(null); // {text, mode} sent from Notes highlight → Tutor
  const [tutorNoteId, setTutorNoteId] = useState(null); // note the tutor is currently "looking at"
  const [tutorFileId, setTutorFileId] = useState(null); // bin file the tutor is currently "looking at"
  const [tutorOpen, setTutorOpen] = useState(false); // quick-access panel; the full Tutor page is separate
  // Position + size of the floating tutor panel — null means "docked to the default" (the
  // `top/right/bottom: 16, width: min(400px, ...)` placement below); once the user drags or
  // resizes it, holds explicit pixel {left, top, width, height} and the panel switches to that
  // instead, free to sit and size anywhere within the viewport.
  const [tutorPanelRect, setTutorPanelRect] = useState(null);
  const tutorPanelRef = useRef(null);
  const tutorDragRef = useRef({ startX: 0, startY: 0, startLeft: 0, startTop: 0 });
  const tutorResizeRef = useRef({ startX: 0, startY: 0, startWidth: 0, startHeight: 0, startLeft: 0, startTop: 0 });
  const [tutorDragging, setTutorDragging] = useState(false);
  const [tutorResizing, setTutorResizing] = useState(false);
  const TUTOR_PANEL_MIN_WIDTH = 320;
  const TUTOR_PANEL_MIN_HEIGHT = 320;
  const startTutorPanelDrag = (e) => {
    const el = tutorPanelRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    tutorDragRef.current = { startX: e.clientX, startY: e.clientY, startLeft: rect.left, startTop: rect.top };
    setTutorPanelRect(r => r || { left: rect.left, top: rect.top, width: rect.width, height: rect.height });
    setTutorDragging(true);
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const moveTutorPanelDrag = (e) => {
    if (!tutorDragging) return;
    const { startX, startY, startLeft, startTop } = tutorDragRef.current;
    const { width, height } = tutorPanelRef.current.getBoundingClientRect();
    const maxLeft = window.innerWidth - width - 16;
    const maxTop = window.innerHeight - height - 16;
    const nextLeft = Math.min(Math.max(startLeft + (e.clientX - startX), 16), Math.max(maxLeft, 16));
    const nextTop = Math.min(Math.max(startTop + (e.clientY - startY), 16), Math.max(maxTop, 16));
    setTutorPanelRect(r => ({ ...r, left: nextLeft, top: nextTop }));
  };
  const endTutorPanelDrag = (e) => {
    setTutorDragging(false);
    if (e.currentTarget.hasPointerCapture?.(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
  };
  // Bottom-right corner drag — resizes width/height while keeping the panel's top-left pinned.
  const startTutorPanelResize = (e) => {
    e.stopPropagation();
    const el = tutorPanelRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    tutorResizeRef.current = { startX: e.clientX, startY: e.clientY, startWidth: rect.width, startHeight: rect.height, startLeft: rect.left, startTop: rect.top };
    setTutorPanelRect(r => r || { left: rect.left, top: rect.top, width: rect.width, height: rect.height });
    setTutorResizing(true);
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const moveTutorPanelResize = (e) => {
    if (!tutorResizing) return;
    const { startX, startY, startWidth, startHeight, startLeft, startTop } = tutorResizeRef.current;
    const maxWidth = window.innerWidth - startLeft - 16;
    const maxHeight = window.innerHeight - startTop - 16;
    const nextWidth = Math.min(Math.max(startWidth + (e.clientX - startX), TUTOR_PANEL_MIN_WIDTH), Math.max(maxWidth, TUTOR_PANEL_MIN_WIDTH));
    const nextHeight = Math.min(Math.max(startHeight + (e.clientY - startY), TUTOR_PANEL_MIN_HEIGHT), Math.max(maxHeight, TUTOR_PANEL_MIN_HEIGHT));
    setTutorPanelRect(r => ({ ...r, width: nextWidth, height: nextHeight }));
  };
  const endTutorPanelResize = (e) => {
    setTutorResizing(false);
    if (e.currentTarget.hasPointerCapture?.(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
  };
  const [viewingBinFileId, setViewingBinFileId] = useState(null); // whichever Bin file's viewer modal is currently open, if any
  const [account, setAccount] = useState(null);   // { id, name, email } once signed in
  const [bootLoaded, setBootLoaded] = useState(false); // becomes true after the session is checked
  const [saveError, setSaveError] = useState(false); // last cloud save failed, but we have a good baseline — safe to retry
  const [loadFailed, setLoadFailed] = useState(false); // couldn't read cloud AND no local mirror — must reload, never overwrite
  // Blocks autosave when we couldn't establish a trustworthy baseline (cloud unreachable AND no
  // local mirror). Without it, a transient load failure boots the app into empty `freshData`, and
  // the autosave effect would then overwrite the user's real cloud progress with that empty blob.
  const saveGateRef = useRef(true);
  const lastBlobRef = useRef(null); // most recent progress blob, so the "Retry" pill can re-send it
  // First-run tour. `tourIndex` is the step being shown (null = not running); `tourDone`
  // is persisted, and defaults to true for accounts that predate the tour so it never
  // ambushes an existing user — only freshData() writes tourDone: false.
  const [tourIndex, setTourIndex] = useState(null);
  const [tourDone, setTourDone] = useState(true);
  const [tourIntro, setTourIntro] = useState(false); // the "want a tour?" welcome gate
  // Before any account exists we first show the marketing LandingScreen; clicking a
  // CTA flips this to reveal the AuthScreen (in signup or signin mode).
  const [showAuth, setShowAuth] = useState(false);
  const [authMode, setAuthMode] = useState("signup"); // which mode AuthScreen opens in

  // Theme accent and background color apply in minimal mode too — minimal only flattens
  // the surfaces/shadows, it doesn't lock the user out of Thematics.
  const col = THEMES[theme];
  const bgOpt = BG_OPTIONS[bgKey];
  const isDark = bgOpt.dark;
  const T = th(isDark, minimalMode);

  // Wraps the module-level track() with whatever app-wide settings are active right now, so
  // every call site below just names the event — it never has to remember to attach context
  // itself, and a later "does theme affect X" question never has to join against anything.
  const trackEvent = useCallback((eventName, metadata) => {
    track(eventName, metadata, { theme, bgKey, isDark, minimalMode, language });
  }, [theme, bgKey, isDark, minimalMode, language]);

  // "How long someone used the app" isn't one event, it's the gap between the first and last
  // event of a session_id — computed later, at query time, from whichever events already
  // happened to fire. A heartbeat guarantees there's always at least a steady trickle to measure
  // even during a long stretch of just reading/studying with no clicks, which an approach that
  // only logged "session end" (unreliable — a closed tab or dead connection never sends it)
  // would miss entirely for anyone who didn't otherwise interact right at the end.
  useEffect(() => {
    if (!bootLoaded || !account) return;
    trackEvent("session_start", {});
    const id = setInterval(() => trackEvent("session_heartbeat", {}), 30000);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bootLoaded, account]);

  // Sidebar rows: resting fill (highlighted when it's the current page) and the slightly
  // darker fill they take on hover, so it's obvious which row the cursor is over.
  const navBg = (active) => active
    ? (minimalMode ? (isDark ? "#ffffff1f" : "#EDEDED") : (isDark ? col.primary + "33" : col.light))
    : "transparent";
  const navHoverBg = (active) => active
    ? (minimalMode ? (isDark ? "#ffffff2e" : "#E2E2E2") : (isDark ? col.primary + "4d" : col.primary + "33"))
    : (minimalMode ? (isDark ? "#ffffff12" : "#F1F1EF") : (isDark ? "#ffffff14" : col.primary + "14"));
  const navHover = (active) => ({
    onMouseEnter: e => { e.currentTarget.style.background = navHoverBg(active); },
    onMouseLeave: e => { e.currentTarget.style.background = navBg(active); },
  });

  const addXP = useCallback((amount) => {
    setXp(prev => {
      const next = prev + amount;
      if (Math.floor(prev / 100) < Math.floor(next / 100)) {
        if (soundOn) playSound("levelup");
        addNotification("Level Up! You are now level " + (Math.floor(next / 100) + 1));
      }
      return next;
    });
  }, [soundOn]);

  // Pushes to both: `notifications` is permanent history (the bell dropdown — only goes away
  // when you delete it yourself), `toasts` is just the transient pop-up, which clears itself.
  const addNotification = (msg) => {
    const id = Date.now();
    const entry = { id, msg, time: new Date().toLocaleTimeString() };
    setNotifications(prev => [entry, ...prev.slice(0, 49)]);
    setToasts(prev => [entry, ...prev.slice(0, 4)]);
    setTimeout(() => setToasts(prev => prev.filter(n => n.id !== id)), 4000);
  };

  // Opening a set's share link lands here with ?importSet=<base64> in the URL — decode it and
  // drop a copy straight into this browser's Library, no account or backend involved. Runs once
  // on mount, then strips the param so refreshing (or sharing the tab) doesn't re-import it.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const encoded = params.get("importSet");
    if (!encoded) return;
    try {
      const payload = JSON.parse(decodeURIComponent(escape(atob(encoded))));
      const cards = (Array.isArray(payload.cards) ? payload.cards : []).filter(c => c && c.term && c.def).map((c, i) => ({ id: "c" + Date.now() + i, term: String(c.term), def: String(c.def), type: c.type || "def", note: c.note || "", confidence: 0 }));
      if (!cards.length) throw new Error("empty");
      const newSet = { id: "s" + Date.now(), title: String(payload.title || "Shared set"), subject: payload.subject || "Other", folder: "", color: payload.color || "#60a5fa", cards };
      setSets(prev => [newSet, ...prev]);
      trackEvent("set_created", { source: "shared_link", cardCount: cards.length });
      addNotification(`Imported "${newSet.title}" from a shared link.`);
    } catch {
      addNotification("That share link looks broken — ask for a new one.");
    }
    params.delete("importSet");
    const rest = params.toString();
    window.history.replaceState(null, "", window.location.pathname + (rest ? `?${rest}` : ""));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Folders are user-defined sort labels shared by sets AND notes — subjects or anything else.
  // `folders` holds the list itself (so an empty one still exists to file things into); each set
  // or note separately carries the folder name it's currently filed under.
  const createFolder = (name, opts = {}) => {
    const trimmed = name.trim();
    if (!trimmed) return;
    const exists = folders.some(f => f.toLowerCase() === trimmed.toLowerCase());
    if (exists) return;
    setFolders(prev => [...prev, trimmed]);
    if (!opts.silent) addNotification(`Folder "${trimmed}" created`);
  };
  const renameFolder = (oldName, newName) => {
    const trimmed = newName.trim();
    if (!trimmed || trimmed === oldName) return;
    setFolders(prev => {
      const without = prev.filter(f => f !== oldName);
      return without.some(f => f.toLowerCase() === trimmed.toLowerCase()) ? without : [...without, trimmed];
    });
    setSets(prev => prev.map(s => (s.folder || "").trim() === oldName ? { ...s, folder: trimmed } : s));
    setNotes(prev => prev.map(n => (n.folder || "").trim() === oldName ? { ...n, folder: trimmed } : n));
    setBinFiles(prev => prev.map(f => (f.folder || "").trim() === oldName ? { ...f, folder: trimmed } : f));
    setFolderColors(prev => {
      if (!(oldName in prev)) return prev;
      const { [oldName]: color, ...rest } = prev;
      return { ...rest, [trimmed]: color };
    });
    addNotification(`Folder renamed to "${trimmed}"`);
  };
  // A shared confirmation step for anything destructive and permanent — see ConfirmModal's own
  // comment. Piped down to every page via sharedProps so any delete action anywhere can use it
  // without its own bespoke confirm state.
  const [confirmDialog, setConfirmDialog] = useState(null); // { title, message, confirmLabel, onConfirm, kind }
  // "Don't ask me again" per confirm `kind` (e.g. "delete-file", "delete-set") — a per-device
  // preference, not account data, so it's plain localStorage rather than synced. Keyed by kind
  // so opting out of the file-delete prompt doesn't silently also skip the set/folder ones,
  // which stay separately guarded — each destructive action type keeps its own choice.
  const [skipConfirms, setSkipConfirms] = useState(() => {
    try { return JSON.parse(localStorage.getItem("fminus:skipConfirms") || "{}"); } catch { return {}; }
  });
  const requestConfirm = (opts) => {
    if (opts.kind && skipConfirms[opts.kind]) { opts.onConfirm(); return; }
    setConfirmDialog(opts);
  };
  const skipConfirmKind = (kind) => {
    setSkipConfirms(prev => {
      const next = { ...prev, [kind]: true };
      try { localStorage.setItem("fminus:skipConfirms", JSON.stringify(next)); } catch {}
      return next;
    });
  };
  // Deleting a folder doesn't just remove the folder — it deletes every set, note, and file
  // filed in it, permanently, in one click. That's the single biggest accidental-activation risk
  // in the app (a bare "×" button gave zero warning it would do that), so this asks first
  // whenever there's actually something at stake — an empty folder still deletes immediately,
  // since there's nothing to lose and a confirm there would just be friction for no reason.
  const deleteFolderNow = (name) => {
    const setCount = sets.filter(s => (s.folder || "").trim() === name).length;
    const noteCount = notes.filter(n => (n.folder || "").trim() === name).length;
    const fileCount = binFiles.filter(f => (f.folder || "").trim() === name).length;
    setFolders(prev => prev.filter(f => f !== name));
    setSets(prev => prev.filter(s => (s.folder || "").trim() !== name));
    setNotes(prev => prev.filter(n => (n.folder || "").trim() !== name));
    setBinFiles(prev => prev.filter(f => (f.folder || "").trim() !== name));
    setFolderColors(prev => {
      if (!(name in prev)) return prev;
      const { [name]: _, ...rest } = prev;
      return rest;
    });
    const parts = [];
    if (setCount) parts.push(`${setCount} set${setCount === 1 ? "" : "s"}`);
    if (noteCount) parts.push(`${noteCount} note${noteCount === 1 ? "" : "s"}`);
    if (fileCount) parts.push(`${fileCount} file${fileCount === 1 ? "" : "s"}`);
    addNotification(parts.length ? `Folder "${name}" and ${parts.join(", ")} inside it deleted` : `Folder "${name}" deleted`);
  };
  const deleteFolder = (name) => {
    const setCount = sets.filter(s => (s.folder || "").trim() === name).length;
    const noteCount = notes.filter(n => (n.folder || "").trim() === name).length;
    const fileCount = binFiles.filter(f => (f.folder || "").trim() === name).length;
    const parts = [];
    if (setCount) parts.push(`${setCount} set${setCount === 1 ? "" : "s"}`);
    if (noteCount) parts.push(`${noteCount} note${noteCount === 1 ? "" : "s"}`);
    if (fileCount) parts.push(`${fileCount} file${fileCount === 1 ? "" : "s"}`);
    if (!parts.length) { deleteFolderNow(name); return; }
    requestConfirm({
      title: `Delete "${name}"?`,
      message: `This also permanently deletes everything filed in it — ${parts.join(", ")}. This can't be undone.`,
      confirmLabel: "Delete Folder",
      kind: "delete-folder",
      onConfirm: () => deleteFolderNow(name),
    });
  };
  const setFolderColor = (name, color) => {
    setFolderColors(prev => {
      if (!color) { const { [name]: _, ...rest } = prev; return rest; }
      return { ...prev, [name]: color };
    });
  };
  const dismissTestReminder = (eventId) => {
    setDismissedTestReminders(prev => prev.includes(eventId) ? prev : [...prev, eventId]);
  };
  const trackStudySession = (setId) => {
    setStudiedSetIds(prev => prev.includes(setId) ? prev : [...prev, setId]);
  };
  // Lets the Tutor actually act on "open the green folder" instead of just describing it —
  // jumps to the Library with that folder queued to auto-expand, and makes sure the floating
  // chat panel is (still) open so the conversation keeps going right alongside it.
  const openFolderFromTutor = (folderName) => {
    setLastTutorAction({ type: "navigate", fromPage: page, fromActiveSet: activeSet, fromStudyMode: studyMode });
    setOpenFolderRequest(folderName);
    navigate("library");
    setTutorOpen(true);
  };
  // "Go to the calendar" / "open my sets" — lets the Tutor actually switch pages instead of
  // just telling the student where to click. Restricted to a fixed allowlist matching what's
  // offered in the system prompt, since this string comes straight from the model's reply.
  const navigateFromTutor = (pageId) => {
    const valid = ["home", "library", "bin", "calendar", "explore", "notes", "progress", "badges", "settings"];
    if (!valid.includes(pageId)) return;
    setLastTutorAction({ type: "navigate", fromPage: page, fromActiveSet: activeSet, fromStudyMode: studyMode });
    navigate(pageId);
    setTutorOpen(true);
  };
  // "Make an event today called poop" — same idea, for creating a calendar event directly.
  // Takes an array so a document/photo (or a list the tutor just gave) with several distinct
  // dated items — e.g. two different tests on two different dates — lands as that many separate
  // events in ONE shot, instead of the chat tag only ever being able to create one at a time.
  const createEventsFromTutor = (events) => {
    const valid = (Array.isArray(events) ? events : [events])
      .map(evt => ({
        title: String(evt?.title || "").trim(),
        date: String(evt?.date || "").trim(),
        description: String(evt?.description || "").trim(),
      }))
      .filter(e => e.title && /^\d{4}-\d{2}-\d{2}$/.test(e.date));
    if (!valid.length) return;
    const stamp = Date.now();
    const created = valid.map((e, i) => ({ id: `e${stamp}${i}`, ...e, color: "#60a5fa" }));
    setTestEvents(prev => [...prev, ...created]);
    if (testEvents.length + created.length >= 5) earnBadge("b11"); // Planner — 5 events total
    addNotification(created.length === 1 ? `${created[0].title} added to calendar!` : `${created.length} events added to calendar!`);
    setLastTutorAction({ type: "create_event", eventIds: created.map(e => e.id), title: created.length === 1 ? created[0].title : `${created.length} events`, fromPage: page, fromActiveSet: activeSet, fromStudyMode: studyMode });
    navigate("calendar");
    setTutorOpen(true);
  };
  // Only merges the fields the tutor actually included (matched against the id given in its own
  // system-prompt context) — never overwrites a field the student didn't ask to change. Keeps
  // the previous version around so "undo" restores it exactly, same safety net as any other
  // AI-driven edit in the app.
  const editEventFromTutor = (evt) => {
    const id = String(evt?.id || "").trim();
    const existing = testEvents.find(e => e.id === id);
    if (!existing) return;
    const patch = {};
    if (evt.title !== undefined && String(evt.title).trim()) patch.title = String(evt.title).trim();
    if (evt.date !== undefined && /^\d{4}-\d{2}-\d{2}$/.test(evt.date)) patch.date = evt.date;
    if (evt.description !== undefined) patch.description = String(evt.description).trim();
    if (evt.type !== undefined && String(evt.type).trim()) patch.type = String(evt.type).trim();
    if (!Object.keys(patch).length) return;
    setTestEvents(prev => prev.map(e => e.id === id ? { ...e, ...patch } : e));
    addNotification(`Updated "${existing.title}" on your calendar.`);
    setLastTutorAction({ type: "edit_event", eventId: id, previous: existing, fromPage: page, fromActiveSet: activeSet, fromStudyMode: studyMode });
    navigate("calendar");
    setTutorOpen(true);
  };
  const deleteEventFromTutor = (evt) => {
    const id = String(evt?.id || "").trim();
    const existing = testEvents.find(e => e.id === id);
    if (!existing) return;
    setTestEvents(prev => prev.filter(e => e.id !== id));
    addNotification(`Removed "${existing.title}" from your calendar.`);
    setLastTutorAction({ type: "delete_event", removed: existing, fromPage: page, fromActiveSet: activeSet, fromStudyMode: studyMode });
    navigate("calendar");
    setTutorOpen(true);
  };
  // "Open the flashcards" — jumps straight into a study session for a specific set and mode,
  // instead of leaving the student on the Library list to click into it themselves.
  const startStudyFromTutor = (setId, mode) => {
    const target = sets.find(s => s.id === setId);
    if (!target || !["flashcards", "test", "match", "learn"].includes(mode)) return;
    setLastTutorAction({ type: "navigate", fromPage: page, fromActiveSet: activeSet, fromStudyMode: studyMode });
    setActiveSet(target);
    setStudyMode(mode);
    navigate("study");
    setTutorOpen(true);
  };
  // Reverses whichever of the four Tutor actions above fired most recently — a data-creating
  // action (create_event) gets its data removed too, everything else just goes back to
  // wherever the student was right before the action happened. Single-level: only the last
  // action is remembered, not a full history.
  const undoLastTutorAction = () => {
    const a = lastTutorAction;
    if (!a) return null;
    let label = "that";
    if (a.type === "create_event") {
      const ids = a.eventIds || (a.eventId ? [a.eventId] : []);
      setTestEvents(prev => prev.filter(e => !ids.includes(e.id)));
      label = `adding "${a.title}" to your calendar`;
    } else if (a.type === "edit_event") {
      setTestEvents(prev => prev.map(e => e.id === a.eventId ? a.previous : e));
      label = `editing "${a.previous.title}" on your calendar`;
    } else if (a.type === "delete_event") {
      setTestEvents(prev => [...prev, a.removed]);
      label = `removing "${a.removed.title}" from your calendar`;
    }
    setActiveSet(a.fromActiveSet ?? null);
    setStudyMode(a.fromStudyMode ?? null);
    navigate(a.fromPage || "home");
    setTutorOpen(true);
    setLastTutorAction(null);
    return label;
  };

  const earnBadge = (badgeId) => {
    if (!earnedBadges.includes(badgeId)) {
      setEarnedBadges(prev => [...prev, badgeId]);
      setBadgeEarnedDates(prev => ({ ...prev, [badgeId]: new Date().toLocaleDateString() }));
      const b = BADGES.find(b => b.id === badgeId);
      if (b) { setBadgePopup(b); addXP(b.xp); if (soundOn) playSound("achieve"); }
    }
  };
  useEffect(() => {
    if (!badgePopup) return;
    const t = setTimeout(() => setBadgePopup(null), 4800);
    return () => clearTimeout(t);
  }, [badgePopup]);

  const level = Math.floor(xp / 100) + 1;

  // Stat-based badges — checked centrally against live totals, rather than each one needing
  // its own scattered trigger. Several form tiers of the same underlying stat (Scholar →
  // Unstoppable → Eternal Flame → Iron Will for streak length; Collector → The Architect →
  // Set Machine for sets built; Centurion → 10K Club for XP; Bin Diver → Archivist for bin
  // files; Polymath → Perfect Storm for mastery breadth): crossing one threshold immediately
  // also unlocks the next, harder one once you get there. earnBadge() is idempotent, so
  // re-running this on every relevant change is safe.
  useEffect(() => {
    if (!bootLoaded || !account) return;
    if (streak >= 10) earnBadge("b2");     // Scholar — 10-day streak
    if (streak >= 45) earnBadge("b12");    // Unstoppable — 45-day streak
    if (streak >= 100) earnBadge("b39");   // Centennial — 100-day streak
    if (streak >= 150) earnBadge("b14");   // Eternal Flame — 150-day streak
    if (streak >= 250) earnBadge("b29");   // Iron Will — 250-day streak
    if (sets.length >= 7) earnBadge("b5");     // Collector — 7 sets
    if (sets.length >= 75) earnBadge("b15");   // The Architect — 75 sets
    if (sets.length >= 150) earnBadge("b30");  // Set Machine — 150 sets
    if (level >= 15) earnBadge("b7");      // Legend — Level 15
    if (level >= 25) earnBadge("b37");     // Century — Level 25
    if (xp >= 2500) earnBadge("b26");      // Centurion — 2,500 XP
    if (xp >= 10000) earnBadge("b31");     // 10K Club — 10,000 XP
    if (xp >= 50000) earnBadge("b38");     // 50K Club — 50,000 XP
    if (binFiles.length >= 15) earnBadge("b20"); // Bin Diver — 15 files
    if (binFiles.length >= 50) earnBadge("b32"); // Archivist — 50 files
    if (binFiles.length >= 100) earnBadge("b40"); // Vault Keeper — 100 files
    if (notes.length >= 25) earnBadge("b34");    // Wordsmith — 25 notes
    if (notes.length >= 75) earnBadge("b41");    // Novelist — 75 notes
    if (studiedSetIds.length >= 20) earnBadge("b24"); // Bookworm — 20 distinct sets studied
    if (perfectQuizCount >= 10) earnBadge("b27");     // Flawless — 10 perfect tests
    if (perfectQuizCount >= 25) earnBadge("b42");     // Perfect Season — 25 perfect tests
    if (sessionsCompleted >= 1) earnBadge("b18");     // Focused — 1 finished Test/Match
    if (sessionsCompleted >= 25) earnBadge("b28");    // Marathoner — 25 finished Tests/Matches
    const totalTutorMessages = tutorChats.reduce((n, c) => n + c.messages.filter(m => m.role === "user").length, 0);
    if (totalTutorMessages >= 100) earnBadge("b33"); // Tutor's Pet — 100 messages, lifetime
    // Mastery breadth — every card in every (non-empty) set mastered at once, across enough
    // subjects that one lucky single-subject set can't unlock it. Mastered = confidence >= 2,
    // same bar the library's mastery % uses.
    const nonEmpty = sets.filter(s => s.cards.length > 0);
    const subjects = new Set(nonEmpty.map(s => s.subject || "Other"));
    const allMastered = nonEmpty.length > 0 && nonEmpty.every(s => s.cards.every(c => (c.confidence || 0) >= 2));
    if (subjects.size >= 2 && allMastered) earnBadge("b43"); // Dual Mastery
    if (subjects.size >= 3 && allMastered) earnBadge("b13"); // Polymath
    if (subjects.size >= 4 && allMastered) earnBadge("b35"); // Perfect Storm
    // Grandmaster — the capstone: every other badge already earned.
    const otherBadgeIds = BADGES.filter(b => b.id !== "b36").map(b => b.id);
    if (otherBadgeIds.every(id => earnedBadges.includes(id))) earnBadge("b36");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [streak, sets, level, xp, bootLoaded, account, binFiles, notes, studiedSetIds, perfectQuizCount, sessionsCompleted, tutorChats, earnedBadges]);
  const xpInLevel = xp % 100;

  // The sidebar/home "Tutor" entry still opens the full page, same as any other
  // page. The floating bubble (see below) is a separate, additional quick-access panel.
  const navigate = (p) => {
    if (soundOn) playSound("nav");
    if (p === "tutor") setTutorOpen(false); // avoid showing both the full page and the quick panel at once
    // Landing on any non-study page clears the study return target back to its default, so it only
    // stays "notes" for the single session launched straight from Notes.
    if (p !== "study") setStudyReturnTo("library");
    setPage(p);
    setMobileNavOpen(false); // picking a destination closes the mobile drawer
    // One call site covers every page view in the app — see the USAGE ANALYTICS section up top.
    trackEvent("page_view", { page: p });
  };

  const tr = makeTr(language);

  // Keep any still-untouched chat's greeting personalized as the name changes
  useEffect(() => {
    setTutorChats(prev => prev.map(c => (c.messages.length === 1 && c.messages[0].role === "ai"
      ? { ...c, messages: [{ role: "ai", text: `Hi! How can I help you with your studying, ${userName || "there"}?` }] }
      : c)));
  }, [userName]);

  // ---- Per-account storage (Supabase) -----------------------------------
  // Each account's progress lives in its own row in the `profiles` table,
  // protected by Row-Level Security so accounts never mix.
  // A local mirror of the last-known-good blob, keyed by user id. It's the safety net for two
  // failure modes the cloud-only design had no answer for: (1) a save that fails silently, and
  // (2) a *load* that fails transiently — which used to boot the app into empty `freshData` and
  // then let autosave overwrite the real cloud data with nothing.
  const localKey = (userId) => `fminus:data:${userId}`;
  const readLocal = (userId) => {
    try {
      const raw = localStorage.getItem(localKey(userId));
      if (!raw) return null;
      const wrap = JSON.parse(raw);
      return wrap && wrap.blob ? wrap : null; // { blob, at }
    } catch { return null; }
  };
  // Cards can carry base64 images (termImage/defImage) — big binary strings that bloat the
  // mirror and can blow localStorage's ~5MB quota. Drop them before mirroring: the safety net
  // is for text progress, and the images live in the cloud, reappearing once it's reachable.
  const stripHeavy = (blob) => {
    try {
      if (!Array.isArray(blob?.sets) && !Array.isArray(blob?.binFiles)) return blob;
      return {
        ...blob,
        sets: Array.isArray(blob.sets) ? blob.sets.map(s => Array.isArray(s.cards)
          ? { ...s, cards: s.cards.map(({ termImage, defImage, frontImage, backImage, image, ...c }) => c) }
          : s) : blob.sets,
        // Same reasoning as card images above: bin files' base64 content is what actually blows
        // the quota. The cloud copy (saveUserData, unstripped) is the real, permanent home for
        // it — this local mirror only needs to be good enough to survive a network blip.
        binFiles: Array.isArray(blob.binFiles) ? blob.binFiles.map(({ dataUrl, ...f }) => f) : blob.binFiles,
      };
    } catch { return blob; }
  };
  // Mirroring stringifies the whole blob synchronously, so throttle the happy path (rapid study
  // taps otherwise fire one write each). `force` bypasses it so a failed cloud save is always
  // captured immediately — that's exactly the state we can't afford to drop.
  const lastMirrorRef = useRef(0);
  const writeLocal = (userId, blob, force) => {
    const now = Date.now();
    if (!force && now - lastMirrorRef.current < 4000) return;
    lastMirrorRef.current = now;
    try { localStorage.setItem(localKey(userId), JSON.stringify({ blob: stripHeavy(blob), at: now })); } catch {}
  };

  // Load a user's saved progress. Cloud is the source of truth when reachable; the local mirror
  // is the fallback when it isn't, so a network blip never wipes anyone's progress.
  const loadUserData = async (userId) => {
    let cloudFailed = false;
    try {
      const { data, error } = await supabase.from("profiles").select("data").eq("id", userId).maybeSingle();
      if (error) cloudFailed = true;
      else if (data && data.data) return data.data; // cloud hit — trust it
      // data === null with no error means "no row yet" (genuinely new account), not a failure.
    } catch { cloudFailed = true; }

    if (cloudFailed) {
      const local = readLocal(userId);
      if (local) { setSaveError(true); return local.blob; } // offline but we have a mirror — use it
      // Cloud down AND nothing cached: don't let autosave clobber whatever is really in the cloud.
      // We have no trustworthy baseline, so the only safe recovery is a reload, not a save-retry.
      saveGateRef.current = false;
      setLoadFailed(true);
    }
    return null;
  };
  // Save the whole progress blob for a user (insert or update their row) and mirror it locally.
  const saveUserData = async (userId, blob) => {
    if (!userId) return;
    try {
      const { error } = await supabase.from("profiles").upsert({ id: userId, data: blob });
      if (error) throw error;
      setSaveError(false);
      writeLocal(userId, blob, false);      // throttled mirror of known-good state
    } catch {
      writeLocal(userId, blob, true);       // force: don't lose the unsynced state
      setSaveError(true);
    }
  };

  // A brand-new account starts completely clean — nothing carried over.
  const freshData = (name) => ({
    name, sets: [], folders: [], folderColors: {}, dismissedTestReminders: [], studiedSetIds: [], perfectQuizCount: 0, sessionsCompleted: 0, xp: 0, xpHistory: [], earnedBadges: [], badgeEarnedDates: {}, notes: [], testEvents: [], binFiles: [],
    avatar: "bob", theme: "teal", bgKey: "cream", language: "English", minimalMode: false, markColorLabels: {},
    streak: 0, streakFreezes: 1, lastActiveDate: null, claimedStreakMilestones: [],
    tutorChats: [], activeTutorChatId: null, tourDone: false,
  });

  // Push a saved (or fresh) data blob into the live app state.
  const applyData = (d) => {
    setSets(Array.isArray(d.sets) ? d.sets : INITIAL_SETS);
    setFolders(Array.isArray(d.folders) ? d.folders : []);
    setFolderColors(d.folderColors && typeof d.folderColors === "object" ? d.folderColors : {});
    setDismissedTestReminders(Array.isArray(d.dismissedTestReminders) ? d.dismissedTestReminders : []);
    setStudiedSetIds(Array.isArray(d.studiedSetIds) ? d.studiedSetIds : []);
    setPerfectQuizCount(Number.isFinite(d.perfectQuizCount) ? d.perfectQuizCount : 0);
    setSessionsCompleted(Number.isFinite(d.sessionsCompleted) ? d.sessionsCompleted : 0);
    setXp(Number.isFinite(d.xp) ? d.xp : 0);
    setXpHistory(Array.isArray(d.xpHistory) ? d.xpHistory : []);
    setEarnedBadges(Array.isArray(d.earnedBadges) ? d.earnedBadges : []);
    setBadgeEarnedDates(d.badgeEarnedDates && typeof d.badgeEarnedDates === "object" ? d.badgeEarnedDates : {});
    setNotes(Array.isArray(d.notes) ? d.notes : []);
    setTestEvents(Array.isArray(d.testEvents) ? d.testEvents : []);
    // Reconstruct a real, usable File from each file's persisted data: URI — without this a
    // reload would restore the Resource Bin's rows but leave every file dead (unreadable,
    // unviewable, un-generate-from-able), which looks exactly like the file having vanished.
    setBinFiles(Array.isArray(d.binFiles) ? d.binFiles.map(f => {
      if (!f.dataUrl) return f; // no content was ever captured/synced (e.g. offline local mirror) — keep the row, not usable until re-uploaded
      return { ...f, file: dataUrlToFile(f.dataUrl, f.name, f.type), url: f.dataUrl };
    }) : []);
    setAvatar(d.avatar || "bob");
    setTheme(d.theme || "teal");
    setBgKey(d.bgKey || "cream");
    setLanguage(d.language || "English");
    setMinimalMode(!!d.minimalMode);
    setMarkColorLabels(d.markColorLabels && typeof d.markColorLabels === "object" ? d.markColorLabels : {});
    setUserName(d.name || "Student");
    setTourDone(d.tourDone !== false); // missing = an account from before the tour existed → don't ambush them
    if (Array.isArray(d.tutorChats) && d.tutorChats.length) {
      setTutorChats(d.tutorChats);
      setActiveTutorChatId(d.activeTutorChatId && d.tutorChats.some(c => c.id === d.activeTutorChatId) ? d.activeTutorChatId : d.tutorChats[0].id);
    } else {
      const freshId = "c" + Date.now();
      setTutorChats([{ id: freshId, messages: [{ role: "ai", text: `Hi! How can I help you with your studying, ${d.name || "there"}?` }] }]);
      setActiveTutorChatId(freshId);
    }

    // Daily streak: advance on a new calendar day, auto-cover exactly one missed day with
    // a Streak Freeze if one is available, otherwise reset. Runs once per login/boot, and
    // is a no-op if today was already recorded (so re-opening the app the same day is safe).
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const todayStr = localDateStr(today);
    const last = d.lastActiveDate ? new Date(d.lastActiveDate + "T00:00:00") : null;
    let nextStreak = Number.isFinite(d.streak) ? d.streak : 0;
    let nextFreezes = Number.isFinite(d.streakFreezes) ? d.streakFreezes : 0;
    let usedFreeze = false;
    if (!last) {
      nextStreak = nextStreak || 1;
    } else {
      const diffDays = Math.round((today - last) / 86400000);
      if (diffDays === 1) {
        nextStreak = nextStreak + 1;
      } else if (diffDays === 2 && nextFreezes > 0) {
        nextStreak = nextStreak + 1;
        nextFreezes = nextFreezes - 1;
        usedFreeze = true;
      } else if (diffDays > 1) {
        nextStreak = 1;
      }
      // diffDays === 0 (already active today) or negative (clock skew): leave streak as-is
    }
    setStreak(nextStreak);
    setStreakFreezes(nextFreezes);
    setLastActiveDate(todayStr);

    // Claim any streak-path milestones this streak now qualifies for (each claims once, ever).
    const claimed = Array.isArray(d.claimedStreakMilestones) ? d.claimedStreakMilestones : [];
    const newlyClaimed = STREAK_REWARDS.filter(r => nextStreak >= r.days && !claimed.includes(r.days));
    if (newlyClaimed.length) {
      setClaimedStreakMilestones([...claimed, ...newlyClaimed.map(r => r.days)]);
      const bonusXp = newlyClaimed.reduce((sum, r) => sum + r.xp, 0);
      const bonusFreezes = newlyClaimed.reduce((sum, r) => sum + r.freeze, 0);
      if (bonusFreezes) setStreakFreezes(f => f + bonusFreezes);
      if (bonusXp) setTimeout(() => addXP(bonusXp), 300);
      setTimeout(() => addNotification(`Streak milestone reached: ${newlyClaimed[newlyClaimed.length - 1].label}! +${bonusXp} XP${bonusFreezes ? ` and +${bonusFreezes} Streak Freeze` : ""}`), 350);
    } else {
      setClaimedStreakMilestones(claimed);
    }
    if (usedFreeze) setTimeout(() => addNotification("A Streak Freeze covered a missed day — your streak lives on."), 400);
  };

  // Turn a Supabase user into our { id, name, email } account shape and load their saved data.
  const hydrateFromUser = async (user) => {
    const fallbackName = (user.user_metadata && user.user_metadata.name) || (user.email || "").split("@")[0] || "Student";
    let data = freshData(fallbackName);
    const saved = await loadUserData(user.id);
    if (saved) data = { ...data, ...saved };
    applyData(data);
    setAccount({ id: user.id, name: data.name || fallbackName, email: user.email });
    // Covers the email-confirmation path, where the account is created in one session and
    // first actually entered in another — the tour still runs the first time they get in.
    if (data.tourDone === false) { setPage("home"); setTourIntro(true); }
  };

  // On mount: restore the Supabase session so a signed-in user stays signed in across reloads.
  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const { data: { session } } = await supabase.auth.getSession();
        if (active && session && session.user) await hydrateFromUser(session.user);
      } catch (e) {}
      if (active) setBootLoaded(true);
    })();
    return () => { active = false; };
  }, []);

  // Save the signed-in account's whole progress to Supabase whenever anything changes.
  // Debounced — without this, rapid interactions (like flipping through flashcards, where
  // every "Got it"/"Almost"/"Didn't know" tap updates `sets`) fired a network write on every
  // single tap, which is what was actually causing the lag during study sessions.
  useEffect(() => {
    if (!bootLoaded || !account || !saveGateRef.current) return;
    const blob = {
      name: userName, sets, folders, folderColors, dismissedTestReminders, studiedSetIds, perfectQuizCount, sessionsCompleted, xp, xpHistory, earnedBadges, badgeEarnedDates, notes, testEvents, avatar, theme, bgKey, language, minimalMode, markColorLabels,
      streak, streakFreezes, lastActiveDate, claimedStreakMilestones, tutorChats, activeTutorChatId, tourDone,
      // `file` (a raw File object) can't survive JSON.stringify — only `dataUrl` (set once the
      // FileReader conversion kicked off at upload time finishes) actually persists the content.
      binFiles: binFiles.map(({ file, url, ...f }) => f),
    };
    lastBlobRef.current = blob;
    const t = setTimeout(() => { saveUserData(account.id, blob); }, 600);
    return () => clearTimeout(t);
  }, [bootLoaded, account, userName, sets, folders, folderColors, dismissedTestReminders, studiedSetIds, perfectQuizCount, sessionsCompleted, xp, xpHistory, earnedBadges, badgeEarnedDates, notes, testEvents, avatar, theme, bgKey, language, minimalMode, markColorLabels, streak, streakFreezes, lastActiveDate, claimedStreakMilestones, tutorChats, activeTutorChatId, tourDone, binFiles]);

  // Keeps today's xpHistory entry current as XP comes in — every earlier day is left alone
  // (this only ever touches the entry matching today's date), which is what makes the
  // history a real day-by-day record instead of one number that just keeps changing.
  useEffect(() => {
    if (!bootLoaded || !account) return;
    const todayStr = localDateStr();
    setXpHistory(prev => {
      const idx = prev.findIndex(e => e.date === todayStr);
      if (idx === -1) return [...prev, { date: todayStr, xp }].slice(-90);
      if (prev[idx].xp === xp) return prev;
      const next = [...prev]; next[idx] = { date: todayStr, xp }; return next;
    });
  }, [xp, bootLoaded, account]);

  // Create a new account with Supabase Auth (passwords are hashed server-side), then sign in.
  const signUp = async (name, email, password) => {
    if (!name.trim()) return "Please enter your name.";
    const pwErr = validatePassword(password, name, email);
    if (pwErr) return pwErr;
    const { data, error } = await supabase.auth.signUp({
      email: email.trim(),
      password,
      options: { data: { name: name.trim() } },
    });
    if (error) return error.message;
    if (!data.session || !data.user) {
      // Email confirmation is turned on — the user must confirm before a session exists.
      // Tagged as info (not a plain string, like the real error paths) so AuthScreen shows
      // it in green — it's good news, not a failure.
      return { info: "Account created — check your email to confirm, then sign in." };
    }
    const fresh = freshData(name.trim());
    applyData(fresh);
    await saveUserData(data.user.id, fresh);
    setAccount({ id: data.user.id, name: name.trim(), email: data.user.email });
    addNotification(`Welcome, ${name.trim()}!`);
    setPage("home");
    setTourIntro(true);
    return null;
  };

  // Sign in to an existing account and load its saved progress.
  const signInExisting = async (email, password) => {
    const { data, error } = await supabase.auth.signInWithPassword({ email: email.trim(), password });
    if (error) return error.message === "Invalid login credentials" ? "Incorrect email or password." : error.message;
    await hydrateFromUser(data.user);
    addNotification("Welcome back!");
    return null;
  };

  // Forgot password: email a Supabase reset link to the account's address.
  const resetPassword = async (email) => {
    const { error } = await supabase.auth.resetPasswordForEmail(email.trim(), {
      redirectTo: typeof window !== "undefined" ? window.location.origin : undefined,
    });
    if (error) return error.message;
    return null;
  };

  const signOut = async () => {
    try { await supabase.auth.signOut(); } catch (e) {}
    setAccount(null);
    setPage("home");
    applyData(freshData("Student"));
  };

  // Drop a demo test onto tomorrow so the calendar step has something real to point at.
  // Idempotent (fixed id) and clearly labelled so the student can delete it in one tap.
  const seedTourEvent = () => {
    const date = localDateStr(new Date(Date.now() + 86400000));
    setTestEvents(prev => prev.some(e => e.id === "tour-sample")
      ? prev
      : [...prev, { id: "tour-sample", title: "Sample Test (tap to delete)", date, description: "Added by the tour — delete it whenever you like.", color: "#f59e0b" }]);
  };

  // Tour step machine. The tour drives the app itself — each step names the page it wants,
  // and we jump straight there so the student never has to hunt for a button. A step can
  // also seed a demo calendar entry the first time it opens.
  useEffect(() => {
    if (tourIndex === null) return;
    const step = TOUR_STEPS[tourIndex];
    if (!step) return;
    if (step.page && page !== step.page) setPage(step.page);
    if (step.action === "sampleEvent") seedTourEvent();
  }, [tourIndex]);

  // Start (or restart) the guided walkthrough from the welcome gate.
  const beginTour = () => { setTourIntro(false); setPage("home"); setTourIndex(0); };
  const declineTour = () => { setTourIntro(false); setTourDone(true); };
  const tourNext = () => setTourIndex(i => Math.min(i + 1, TOUR_STEPS.length - 1));
  const tourBack = () => setTourIndex(i => Math.max(i - 1, 0));
  const finishTour = () => { setTourIndex(null); setTourIntro(false); setTourDone(true); setPage("home"); };

  const sharedProps = { col, isDark, T, navigate, addXP, earnBadge, addNotification, soundOn, tr, requestConfirm, trackEvent };

  // Quick 5: a fast burst built from the cards you're weakest on, across all your sets.
  const startQuick5 = () => {
    const all = sets.flatMap(s => s.cards.map(c => ({ ...c })));
    if (all.length < 3) { addNotification("Add a few study sets first — try Explore!"); navigate("explore"); return; }
    // Cards actually due for review win over a pure confidence sort — the whole point of
    // scheduling reviews is that a "Got it" card you're not due to see again yet shouldn't
    // bump a card that IS due, even if the due one happens to have a higher confidence.
    all.sort(() => Math.random() - 0.5).sort((a, b) => (a.confidence || 0) - (b.confidence || 0));
    all.sort((a, b) => Number(isCardDue(b)) - Number(isCardDue(a)));
    const quick = { id: "quick5", title: "Quick 5", subject: "Mixed", folder: "", color: col.primary, cards: all.slice(0, Math.min(5, all.length)) };
    setActiveSet(quick); setStudyMode("test"); if (soundOn) playSound("start"); setPage("study");
  };

  // Scheduled Review: only cards that have actually been studied (have a dueDate) and have come
  // due again — never the "never-touched" cards that isCardDue() also treats as due, so the home
  // nudge reflects real spaced-repetition load, not the whole library on day one.
  const startReviewDue = () => {
    const due = sets.flatMap(s => s.cards.map(c => ({ ...c }))).filter(c => c.dueDate && isCardDue(c));
    if (!due.length) return;
    const quick = { id: "review" + Date.now(), title: "Scheduled Review", subject: "Mixed", folder: "", color: col.primary, cards: due.slice(0, 20) };
    setActiveSet(quick); setStudyMode("test"); if (soundOn) playSound("start"); setPage("study");
  };

  // Send highlighted note text to the Tutor (mode "explain" or "diagram").
  const sendToTutor = (text, mode) => { setTutorPrompt({ text, mode }); navigate("tutor"); };
  // Same, but opens the floating quick-access panel over the current page instead of
  // navigating to the full Tutor page — for "ask about this" from inside a study session,
  // where leaving the page would unmount FlashcardMode/QuizMode/LearnMode and lose progress.
  const sendToTutorPanel = (text, mode) => { setTutorPrompt({ text, mode }); setTutorOpen(true); };
  // Open a whole note with the Tutor — it can read it, edit it, and diagram it.
  const openNoteInTutor = (noteId) => { setTutorNoteId(noteId); navigate("tutor"); };
  // Open a Bin file (with its annotation) with the Tutor — it can read the content and the note.
  const openFileInTutor = (fileId) => { setTutorFileId(fileId); navigate("tutor"); };
  // Same attachment, but opens the quick-access panel instead of navigating away — so a file
  // being viewed (e.g. in the Bin's fullscreen viewer) stays open while you ask about it.
  const askTutorInPanel = (fileId) => { setTutorFileId(fileId); setTutorOpen(true); };
  // "Ask AI" on a specific highlight/pin/drawing — attaches the file AND auto-sends a
  // question about that particular mark, instead of just opening an empty chat.
  const askAIAboutMark = (fileId, mark) => {
    let q;
    const selected = mark.selectedText && mark.selectedText.trim();
    if (selected) {
      const userNote = mark.kind !== "box" && mark.note && mark.note.trim();
      q = `Can you help me understand this exact part of the file — "${selected}"?${userNote ? ` My note on it: "${userNote}".` : ""}`;
    } else if (mark.image) {
      // A boxed region with no text under it (a photo, or an image/diagram inside a PDF) —
      // the crop itself (attached below) is what actually shows the AI what was selected, so
      // the question doesn't need to describe a vague on-page location anymore.
      q = "Can you look at what I selected (attached) and help me understand it?";
    } else if (mark.kind === "box") {
      q = `Can you look at ${mark.note ? mark.note.replace(/^\(|\)$/g, "").replace(/^boxed region — /, "") : "the part of this file I selected"} and help me understand it?`;
    } else if (mark.note && mark.note.trim()) {
      q = `About what I marked on this file — "${mark.note.trim()}" — can you help me understand or expand on this?`;
    } else {
      q = "I marked something on this file but didn't leave a note — can you look at the file and help me understand the part I've highlighted or drawn on?";
    }
    if (mark.image) {
      // The crop IS the whole answer to "what did they select" — attach exactly that instead
      // of the whole file, so there's no whole-file attach effect racing to overwrite it.
      setTutorFileId(null);
      setTutorPrompt({ text: q, mode: "explain", image: mark.image, mediaType: mark.mediaType, name: "Selected part of the file" });
    } else {
      setTutorFileId(fileId);
      setTutorPrompt({ text: q, mode: "explain" });
    }
    setTutorOpen(true);
  };
  // What the tutor should know the student is currently doing, for context-aware help
  // (used by the quick-access panel; the full page doesn't need it since it IS the page).
  // Includes the actual current card/question (currentCardContext) when studying, so a plain
  // "explain this" in the panel already has something real to point at.
  const tutorContext = page === "study" && activeSet
    ? `Studying "${activeSet.title}"${studyMode ? ` (${studyMode} mode)` : ""}${currentCardContext ? ` — currently showing: ${currentCardContext}` : ""}`
    : (PAGE_TITLES[page] || "Home");
  const tutorPanelOpen = tutorOpen && page !== "tutor";
  const { rendered: tutorPanelRendered, closing: tutorPanelClosing } = useExitAnimation(tutorPanelOpen, 420);
  const tutorBubbleOpen = !tutorOpen && page !== "tutor";
  const { rendered: tutorBubbleRendered, closing: tutorBubbleClosing } = useExitAnimation(tutorBubbleOpen, 150);

  const goToCreateSet = () => { setEditingSetId(null); navigate("createSet"); };
  const goToEditSet = (id) => { setEditingSetId(id); navigate("createSet"); };
  const pages = {
    home:     <HomePage sets={sets} testEvents={testEvents} xp={xp} level={level} xpInLevel={xpInLevel} streak={streak} onQuick5={startQuick5} onReviewDue={startReviewDue} onNewSet={goToCreateSet} onViewEvent={(dateStr) => { setCalendarFocusDate(dateStr); navigate("calendar"); }} {...sharedProps} />,
    library:  <LibraryPage sets={sets} setSets={setSets} folders={folders} createFolder={createFolder} renameFolder={renameFolder} deleteFolder={deleteFolder} folderColors={folderColors} setFolderColor={setFolderColor} openFolderRequest={openFolderRequest} clearOpenFolderRequest={() => setOpenFolderRequest(null)} setActiveSet={setActiveSet} setStudyMode={setStudyMode} onNewSet={goToCreateSet} onEditSet={goToEditSet} {...sharedProps} />,
    study:    activeSet && studyMode ? <StudyPage set={activeSet} mode={studyMode} returnTo={studyReturnTo} setSets={setSets} onSessionStart={trackStudySession} setPerfectQuizCount={setPerfectQuizCount} setSessionsCompleted={setSessionsCompleted} sendToTutor={sendToTutorPanel} onCardContextChange={setCurrentCardContext} flipCardSignal={flipCardSignal} {...sharedProps} /> : null,
    createSet:<CreateSetPage sets={sets} setSets={setSets} folders={folders} createFolder={createFolder} editSet={sets.find(s => s.id === editingSetId) || null} onDoneEdit={() => setEditingSetId(null)} setBinFiles={setBinFiles} {...sharedProps} />,
    // Resource Bin is just for files — but files here can be pulled into the Tutor, turned
    // into Notes, or turned into a Sets deck, from anywhere in the app.
    bin:      <BinPage binFiles={binFiles} setBinFiles={setBinFiles} setSets={setSets} sets={sets} setNotes={setNotes} setActiveSet={setActiveSet} setStudyMode={setStudyMode} openFileInTutor={openFileInTutor} onViewFileChange={setViewingBinFileId} askAIAboutMark={askAIAboutMark} markColorLabels={markColorLabels} setMarkColorLabels={setMarkColorLabels} folders={folders} createFolder={createFolder} renameFolder={renameFolder} deleteFolder={deleteFolder} folderColors={folderColors} setFolderColor={setFolderColor} onNotesGenerated={(folderName) => { setOpenNotesFolderRequest(folderName); navigate("notes"); }} onAttachFileToTutor={(fileId) => { setTutorFileId(fileId); setTutorOpen(true); }} {...sharedProps} />,
    calendar: <CalendarPage testEvents={testEvents} setTestEvents={setTestEvents} sets={sets} focusDate={calendarFocusDate} clearFocusDate={() => setCalendarFocusDate(null)} {...sharedProps} />,
    tutor:    <TutorPage messages={activeTutorMessages} setMessages={setActiveTutorMessages} chats={tutorChats} activeChatId={activeTutorChatId} onNewChat={newTutorChat} onSwitchChat={setActiveTutorChatId} onDeleteChat={deleteTutorChat} onDeleteAllChats={deleteAllTutorChats} onRenameChat={renameTutorChat} sets={sets} setSets={setSets} folders={folders} folderColors={folderColors} onOpenFolder={openFolderFromTutor} onNavigate={navigateFromTutor} onCreateEvent={createEventsFromTutor} onEditEvent={editEventFromTutor} onDeleteEvent={deleteEventFromTutor} onStartStudy={startStudyFromTutor} onUndo={undoLastTutorAction} onFlipCard={flipCardFromTutor} binFiles={binFiles} testEvents={testEvents} dismissedTestReminders={dismissedTestReminders} onDismissTestReminder={dismissTestReminder} xp={xp} level={level} streak={streak} streakFreezes={streakFreezes} earnedBadges={earnedBadges} userName={userName} initialPrompt={tutorPrompt} clearPrompt={() => setTutorPrompt(null)} notes={notes} setNotes={setNotes} attachedNoteId={tutorNoteId} clearAttachedNote={() => setTutorNoteId(null)} attachedFileId={tutorFileId} clearAttachedFile={() => setTutorFileId(null)} {...sharedProps} />,
    explore:  <ExplorePage sets={sets} setSets={setSets} notes={notes} {...sharedProps} />,
    notes:    <NotesPage notes={notes} setNotes={setNotes} setSets={setSets} setActiveSet={setActiveSet} setStudyMode={setStudyMode} setStudyReturnTo={setStudyReturnTo} sendToTutor={sendToTutor} openNoteInTutor={openNoteInTutor} goToSets={() => navigate("library")} folders={folders} createFolder={createFolder} renameFolder={renameFolder} deleteFolder={deleteFolder} folderColors={folderColors} setFolderColor={setFolderColor} openFolderRequest={openNotesFolderRequest} clearOpenFolderRequest={() => setOpenNotesFolderRequest(null)} setBinFiles={setBinFiles} {...sharedProps} />,
    progress: <ProgressPage sets={sets} xp={xp} xpHistory={xpHistory} level={level} xpInLevel={xpInLevel} streak={streak} lastActiveDate={lastActiveDate} earnedBadges={earnedBadges} setActiveSet={setActiveSet} setStudyMode={setStudyMode} sendToTutor={sendToTutor} {...sharedProps} />,
    badges:   <BadgesPage earnedBadges={earnedBadges} badgeEarnedDates={badgeEarnedDates} {...sharedProps} />,
    settings: <SettingsPage theme={theme} setTheme={setTheme} bgKey={bgKey} setBgKey={setBgKey} soundOn={soundOn} setSoundOn={setSoundOn} latexMath={latexMath} setLatexMath={setLatexMath} minimalMode={minimalMode} setMinimalMode={setMinimalMode} language={language} setLanguage={setLanguage} avatar={avatar} setAvatar={setAvatar} userName={userName} setUserName={setUserName} account={account} onSignOut={signOut} level={level} xp={xp} xpInLevel={xpInLevel} {...sharedProps} />,
  };

  const navGroups = [
    { label: null, items: [{ id: "home", label: "Home" }] },
    {
      label: "Study", items: [
        { id: "explore",  label: "Explore" },
        { id: "calendar", label: "Calendar" },
        { id: "tutor",    label: "Tutor" },
      ]
    },
    {
      label: "My Stuff", items: [
        { id: "library", label: "Sets" },
        { id: "bin",     label: "Resource Bin" },
        { id: "notes",   label: "Notes" },
      ]
    },
    {
      label: "Progress", items: [
        { id: "badges",   label: "Badges" },
        { id: "progress", label: "Progress" },
      ]
    },
  ];

  // Sidebar: always visible as a thin rail; expands on hover
  // Material Design standard: 256px navigation drawer, 56px collapsed icon rail
  // Minimal mode instead uses a fixed-width, always-labeled sidebar (per the reference
  // mockup) — normal mode's hover-collapse rail is untouched.
  // On mobile the sidebar floats over the page (position:fixed) as a 260px drawer, so it
  // no longer occupies layout width — main content gets the full viewport. On tablet
  // there's no hover to expand the rail with, but plenty of width to not need a drawer —
  // so it's simply always shown at the expanded, labeled width instead.
  const sidebarW = isMobile ? 260 : (minimalMode || isTablet ? 220 : (sidebarHovered ? 256 : 56));
  const sidebarExpanded = isMobile ? mobileNavOpen : (minimalMode || isTablet || sidebarHovered);
  // Minimal/tablet sit at one constant width forever, so keeping them as a plain in-flow flex
  // item (below) never reflows anything. The hover-expand rail is the one case whose width
  // actually changes live — as an in-flow item that used to shrink the whole page's content by
  // 200px on every hover, which is exactly why text kept rewrapping/jiggling just from moving
  // the mouse near the edge. It renders "on top of" the page instead now (fixed, not in-flow),
  // with a constant 56px placeholder below reserving its rail width so nothing else has to move.
  const sidebarOverlays = !isMobile && !minimalMode && !isTablet;

  // Before the app shows, wait for storage, then require an account. A first-time
  // visitor sees the marketing LandingScreen; a CTA there reveals the AuthScreen.
  if (!bootLoaded || !account) {
    const sharedStyle = (
      <style>{`
        @keyframes rise { from { opacity: 0; transform: translateY(16px); } to { opacity: 1; transform: translateY(0); } }
        input, textarea, button, select { font-family: inherit; }
        .rise { animation: rise .5s cubic-bezier(.22,.61,.36,1) both; }
        button { transition: filter .15s ease, transform .12s ease; }
        button:hover:not(:disabled) { filter: brightness(0.93); }
        button:active:not(:disabled) { transform: translateY(1px); }
        input { color-scheme: ${isDark ? "dark" : "light"}; }
        ${FM_DOTS_CSS}
      `}</style>
    );

    // Landing teaser — only once storage has loaded and the visitor hasn't chosen a CTA yet.
    if (bootLoaded && !showAuth) {
      return (
        <>
          {sharedStyle}
          <LandingScreen
            col={col} isDark={isDark} T={T} bg={bgOpt.hex} mobile={isMobile}
            onGetStarted={() => { setAuthMode("signup"); setShowAuth(true); }}
            onSignIn={() => { setAuthMode("signin"); setShowAuth(true); }}
          />
        </>
      );
    }

    return (
      <div style={{ minHeight: "100vh", background: bgOpt.hex, color: T.text, fontFamily: "'Inter', system-ui, sans-serif", display: "flex", alignItems: "center", justifyContent: "center", padding: 20 }}>
        {sharedStyle}
        {!bootLoaded
          ? <div style={{ color: T.textMuted, fontSize: 14 }}>Loading your account<Dots /></div>
          : <AuthScreen col={col} isDark={isDark} T={T} onSignUp={signUp} onSignIn={signInExisting} onResetPassword={resetPassword} initialMode={authMode} onBack={() => setShowAuth(false)} />}
      </div>
    );
  }

  return (
    <MinimalModeContext.Provider value={minimalMode}>
    <DarkModeContext.Provider value={isDark}>
    <LatexModeContext.Provider value={latexMath}>
    <MobileModeContext.Provider value={isMobile}>
    <div style={{
      display: "flex", height: "100dvh", background: bgOpt.hex, color: T.text,
      fontFamily: "'Inter', system-ui, sans-serif", overflow: "hidden",
      "--sh-sm": minimalMode ? "none" : (isDark ? "0 1px 2px rgba(0,0,0,0.45)" : "0 1px 3px rgba(15,23,42,0.06)"),
      "--sh-md": minimalMode ? "none" : (isDark ? "0 6px 18px rgba(0,0,0,0.45)" : "0 6px 18px rgba(15,23,42,0.09)"),
      "--sh-lg": minimalMode ? "none" : (isDark ? "0 18px 44px rgba(0,0,0,0.55)" : "0 18px 44px rgba(15,23,42,0.16)"),
      "--sh-lift": minimalMode ? "none" : (isDark ? "0 14px 30px rgba(0,0,0,0.55)" : "0 14px 30px rgba(15,23,42,0.14)"),
      "--hairline": T.border,
    }}>
      <style>{`
        * { box-sizing: border-box; }
        html { scroll-behavior: smooth; }
        [style*="overflow"] { scroll-behavior: smooth; -webkit-overflow-scrolling: touch; }
        ::-webkit-scrollbar { width: 6px; height: 6px; } ::-webkit-scrollbar-track { background: transparent; } ::-webkit-scrollbar-thumb { background: #94a3b833; border-radius: 4px; }
        ::-webkit-scrollbar-thumb:hover { background: #94a3b855; }
        input, textarea, select { color-scheme: ${isDark ? "dark" : "light"}; }
        input, textarea, button, select { font-family: inherit; }
        /* Accent face for stat numbers (XP, level, streak) — tabular figures line up
           cleanly as they change, and a monospace face for numbers reads more "considered." */
        .stat-num { font-family: ${minimalMode ? "'Space Grotesk', ui-monospace, sans-serif" : "'JetBrains Mono', ui-monospace, 'SF Mono', monospace"}; font-variant-numeric: tabular-nums; letter-spacing: -0.02em; }
        .display-face { font-family: 'Space Grotesk', 'Inter', system-ui, sans-serif; }
        /* Physical motion: big, transform-driven slides — things arrive FROM somewhere and
           leave TOWARD somewhere, rather than just fading. Opacity is a light finishing
           touch, not the main effect. Backdrops are the one exception (a dimming veil has
           nowhere to "slide" from). */
        @keyframes slideIn { from { opacity: 0; transform: translateX(60px); } to { opacity: 1; transform: translateX(0); } }
        @keyframes slideOut { from { opacity: 1; transform: translateX(0); } to { opacity: 0; transform: translateX(60px); } }
        @keyframes fadeIn { from { opacity: 0; transform: translateX(-8px); } to { opacity: 1; transform: translateX(0); } }
        @keyframes fadeOut { from { opacity: 1; transform: translateX(0); } to { opacity: 0; transform: translateX(-8px); } }
        @keyframes rise { from { opacity: 0; transform: translateY(16px); } to { opacity: 1; transform: translateY(0); } }
        @keyframes blink { 0%, 50% { opacity: 1; } 51%, 100% { opacity: 0; } }
        @keyframes bounceDot { 0%, 80%, 100% { transform: translateY(0); opacity: .45; } 40% { transform: translateY(-6px); opacity: 1; } }
        /* A gentler, organic drift for the Tutor "thinking" dots — small movement
           in both axes plus a light scale pulse, not a rigid up-down bounce. */
        @keyframes floatDot {
          0%   { transform: translate(0, 0) scale(1); opacity: .5; }
          25%  { transform: translate(1.5px, -5px) scale(1.15); opacity: 1; }
          50%  { transform: translate(-1.5px, -1px) scale(0.9); opacity: .65; }
          75%  { transform: translate(-1px, -6px) scale(1.1); opacity: 1; }
          100% { transform: translate(0, 0) scale(1); opacity: .5; }
        }
        /* The "generating image" indicator — a circular bubble with the F mark inside, filling
           like a liquid gauge while the request is in flight. Eases toward ~90% and holds there
           (real generation time is unknown, so this never claims to know when it'll finish) —
           the moment the image actually lands, the bubble is swapped for it with imgPopIn below,
           which reads as "it finished filling and became the picture." */
        @keyframes tutorImgFill {
          0%   { transform: translateY(0); }
          100% { transform: translateY(-64px); }
        }
        @keyframes imgPopIn {
          from { opacity: 0; transform: scale(0.92); }
          to   { opacity: 1; transform: scale(1); }
        }
        @keyframes badgeIn { from { opacity: 0; transform: translateX(90px); } to { opacity: 1; transform: translateX(0); } }
        @keyframes badgeOut { from { opacity: 1; transform: translateX(0); } to { opacity: 0; transform: translateX(90px); } }
        @keyframes badgePulse { 0%, 100% { transform: scale(1); } 50% { transform: scale(1.08); } }
        @keyframes checkPop { from { opacity: 0; transform: scale(0.4); } to { opacity: 1; transform: scale(1); } }
        @keyframes cardFeedback {
          0%   { opacity: 0; transform: translateX(-50%) translateY(6px) scale(0.85); }
          15%  { opacity: 1; transform: translateX(-50%) translateY(-4px) scale(1.05); }
          25%  { transform: translateX(-50%) translateY(0) scale(1); }
          75%  { opacity: 1; transform: translateX(-50%) translateY(0) scale(1); }
          100% { opacity: 0; transform: translateX(-50%) translateY(-16px) scale(0.95); }
        }
        ${FM_DOTS_CSS}
        @keyframes dropIn { from { opacity: 0; transform: translateY(-18px); } to { opacity: 1; transform: translateY(0); } }
        @keyframes dropOut { from { opacity: 1; transform: translateY(0); } to { opacity: 0; transform: translateY(-18px); } }
        @keyframes modalIn { from { opacity: 0; transform: scale(0.8) translateY(40px); } to { opacity: 1; transform: scale(1) translateY(0); } }
        @keyframes modalOut { from { opacity: 1; transform: scale(1) translateY(0); } to { opacity: 0; transform: scale(0.8) translateY(40px); } }
        @keyframes backdropIn { from { opacity: 0; } to { opacity: 1; } }
        @keyframes backdropOut { from { opacity: 1; } to { opacity: 0; } }
        @keyframes panelIn { from { opacity: 0; transform: translateX(120%); } to { opacity: 1; transform: translateX(0); } }
        @keyframes panelOut { from { opacity: 1; transform: translateX(0); } to { opacity: 0; transform: translateX(120%); } }
        @keyframes bubbleIn { from { opacity: 0; transform: translateY(50px) scale(0.4); } to { opacity: 1; transform: translateY(0) scale(1); } }
        @keyframes bubbleOut { from { opacity: 1; transform: translateY(0) scale(1); } to { opacity: 0; transform: translateY(50px) scale(0.4); } }
        /* Suggestion-chip marquee. The track holds two identical copies, so translating it
           left by exactly half its width lands copy #2 pixel-for-pixel where copy #1 began —
           the loop point is invisible. Uses translate3d (GPU-composited, sub-pixel) rather
           than nudging scrollLeft, which snaps to whole pixels and judders. */
        @keyframes suggMarquee { from { transform: translate3d(0,0,0); } to { transform: translate3d(-50%,0,0); } }
        @media (prefers-reduced-motion: reduce) { .sugg-track { animation: none !important; } }
        .caret { display: inline-block; width: 7px; height: 1.05em; transform: translateY(2px); margin-left: 1px; border-radius: 2px; background: currentColor; animation: blink 1s steps(1) infinite; }
        /* The Tutor's per-message edit (pencil) button — hidden until you hover the row it
           belongs to, like ChatGPT's. Touch devices have no hover, so it stays visible there
           instead of being permanently unreachable. */
        .msg-edit-btn { opacity: 0; transition: opacity 0.12s; }
        .tutor-msg-row:hover .msg-edit-btn { opacity: 1; }
        @media (hover: none) { .msg-edit-btn { opacity: 1; } }
        /* Phone layout: the generous 24px page gutters cost too much of a narrow screen,
           so trim the horizontal padding of each page's root wrapper (top/bottom keep theirs). */
        @media (max-width: 700px) {
          .fm-main > div { padding-left: 14px !important; padding-right: 14px !important; }
        }
        /* Depth system: cards lead with shadow, not borders */
        /* Notion-style restraint: flat cards with a hairline border, not a shadow, by
           default — shadow is reserved for things that hover/lift or truly float above
           the page (modals, popups). .card-md opts back into a resting shadow for the
           handful of surfaces that want to read as elevated even at rest. */
        .card { border: 1px solid var(--hairline) !important; box-shadow: none; transition: transform .26s cubic-bezier(.22,.61,.36,1), box-shadow .26s cubic-bezier(.22,.61,.36,1), border-color .18s ease, filter .18s ease; }
        .card-md { box-shadow: var(--sh-md) !important; border-color: transparent !important; }
        .lift { cursor: pointer; }
        .lift:hover { transform: translateY(-4px); box-shadow: var(--sh-lift) !important; border-color: transparent !important; }
        .rise { animation: rise .5s cubic-bezier(.22,.61,.36,1) both; }
        /* Buttons: smooth, and darken under the cursor for clear hover feedback */
        button { transition: transform .12s cubic-bezier(.22,.61,.36,1), box-shadow .2s ease, border-color .2s ease, background .2s ease, opacity .2s ease, filter .15s ease; }
        button:hover:not(:disabled) { filter: brightness(0.92); }
        button:active:not(:disabled) { transform: translateY(1px); filter: brightness(0.86); }
        ${minimalMode ? `
        /* Minimal mode is a real low-power mode, not just a quieter palette — every .card
           carries a transform/box-shadow transition whether it's ever touched or not, and
           .lift's hover state moves + shadows the element, which is real ongoing compositing
           work when there's a whole grid of them (Library, Explore...) on a slow device.
           Drop the transform/shadow and fall back to a plain brightness dim — works whether
           or not the element even has a border, unlike a border-color swap would. */
        .card { transition: border-color .12s ease; }
        .lift:hover { transform: none; box-shadow: none !important; filter: brightness(0.97); }
        .card.lift:hover { border-color: ${T.text}66 !important; }
        ` : ""}
        /* 3D flashcard flip — user-select: none because clicking to flip (badges use the same
           flip mechanic) otherwise catches the term/definition text in a selection highlight
           if the click drags even slightly, which reads as broken on every single flip. */
        .flip-scene { perspective: 1400px; user-select: none; -webkit-user-select: none; }
        .flip-card { position: relative; transform-style: preserve-3d; transition: transform .6s cubic-bezier(.22,.68,.28,1); }
        .flip-card.is-flipped { transform: rotateY(180deg); }
        .flip-face { position: absolute; inset: 0; backface-visibility: hidden; -webkit-backface-visibility: hidden; display: flex; align-items: center; justify-content: center; }
        .flip-back { transform: rotateY(180deg); }
        /* backface-visibility: hidden hides a rotated-away face visually, but doesn't reliably
           stop it from hit-testing mid-rotation across browsers — so a hover-driven .lift
           transform on an earned badge's front face could fire while it's rotating out of view,
           popping/jumping right as the card flips. Only the currently-visible face may be hovered. */
        .flip-card:not(.is-flipped) .flip-back { pointer-events: none; }
        .flip-card.is-flipped .flip-face:not(.flip-back) { pointer-events: none; }
        /* .lift's translateY hover is meant for flat cards resting on the page — stacked with
           the parent .flip-card's own rotateY transform in the same 3D context, it fights that
           rotation instead of just nudging the card, which is the other half of the flip glitch. */
        .flip-card .lift:hover { transform: none; }
      `}</style>

      {/* Mobile drawer backdrop — tap outside the drawer to dismiss it. */}
      {isMobile && mobileNavOpen && (
        <div onClick={() => setMobileNavOpen(false)} style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.45)", zIndex: 190, animation: "backdropIn 0.2s ease both" }} />
      )}

      {/* A constant-width placeholder holds the hover-expand rail's collapsed space in the
          flex flow — the rail itself renders fixed/overlaid below, so growing it on hover
          never touches this and never reflows the page. */}
      {sidebarOverlays && <div style={{ width: 56, flexShrink: 0, flexGrow: 0 }} />}

      {/* ── SIDEBAR ── */}
      <aside
        onMouseEnter={() => !isMobile && setSidebarHovered(true)}
        onMouseLeave={() => !isMobile && setSidebarHovered(false)}
        style={isMobile ? {
          position: "fixed", top: 0, bottom: 0, left: 0, width: sidebarW,
          transform: mobileNavOpen ? "translateX(0)" : "translateX(-100%)",
          transition: "transform 0.26s cubic-bezier(.4,0,.2,1)",
          background: T.header, borderRight: `1px solid ${T.border}`,
          display: "flex", flexDirection: "column", overflow: "hidden", zIndex: 200,
          boxShadow: mobileNavOpen ? "0 12px 40px rgba(0,0,0,0.35)" : "none",
          backdropFilter: minimalMode ? "none" : "blur(12px)",
        } : sidebarOverlays ? {
          position: "fixed", top: 0, bottom: 0, left: 0, width: sidebarW, willChange: "width",
          transition: "width 0.24s cubic-bezier(.4,0,.2,1)",
          background: T.header, borderRight: `1px solid ${T.border}`,
          display: "flex", flexDirection: "column",
          overflow: "hidden", zIndex: 60,
          boxShadow: sidebarHovered ? "var(--sh-lg)" : "none",
          backdropFilter: "blur(12px)",
        } : {
          width: sidebarW, flexShrink: 0, flexGrow: 0, willChange: "width",
          transition: minimalMode ? "none" : "width 0.24s cubic-bezier(.4,0,.2,1)",
          background: T.header, borderRight: `1px solid ${T.border}`,
          display: "flex", flexDirection: "column",
          overflow: "hidden", zIndex: 50,
          backdropFilter: minimalMode ? "none" : "blur(12px)",
        }}>
        {/* Logo */}
        <div style={{ height: 56, display: "flex", alignItems: "center", padding: minimalMode ? "0 16px" : "0 14px", borderBottom: `1px solid ${T.border}`, flexShrink: 0, overflow: "hidden" }}>
          <div style={{ width: minimalMode ? 22 : 24, height: minimalMode ? 22 : 24, borderRadius: 6, background: minimalMode ? T.text : col.primary, flexShrink: 0, display: "flex", alignItems: "center", justifyContent: "center", color: minimalMode ? T.surface : "#fff", fontSize: 12, fontWeight: minimalMode ? 500 : 800 }}>F</div>
          {sidebarExpanded && <span className={minimalMode ? "" : ""} style={{ marginLeft: 10, fontWeight: minimalMode ? 500 : 800, fontSize: minimalMode ? 14 : 15, color: minimalMode ? T.text : col.primary, whiteSpace: "nowrap", animation: sidebarHovered && !minimalMode ? "fadeIn 0.15s ease" : "none" }}>{minimalMode ? "F-Minus" : "F-Minus AI"}</span>}
        </div>

        {/* Nav */}
        <nav style={{ flex: 1, overflowY: "auto", overflowX: "hidden", padding: minimalMode ? "12px 10px 8px" : "18px 6px 8px", scrollBehavior: "smooth" }}>
          {navGroups.map((group, gi) => (
            <div key={gi}>
              {/* Fixed-height group divider — always the same element/height in both hover states
                  (only its content crossfades), so nav buttons below never shift on hover. */}
              {group.label && (
                <div style={{ height: minimalMode ? 22 : 24, display: "flex", alignItems: "center", padding: sidebarExpanded ? (minimalMode ? "0 6px" : "0 8px") : "0 4px", marginTop: gi > 0 ? (minimalMode ? 10 : 6) : 0 }}>
                  {sidebarExpanded ? (
                    minimalMode
                      ? <span style={{ fontSize: 12, fontWeight: 400, color: T.textMuted, whiteSpace: "nowrap" }}>{tr(group.label)}</span>
                      : <span style={{ fontSize: 10, fontWeight: 700, color: T.textMuted, textTransform: "uppercase", letterSpacing: "0.08em", whiteSpace: "nowrap", animation: "fadeIn 0.15s ease" }}>{tr(group.label)}</span>
                  ) : (
                    gi > 0 && <div style={{ height: 1, width: "100%", background: T.border }} />
                  )}
                </div>
              )}
              {group.items.map(item => (
                <button key={item.id} data-tour-nav={item.id} onClick={() => navigate(item.id)} title={tr(item.label)} {...navHover(page === item.id)} style={{
                  display: "flex", alignItems: "center", gap: minimalMode ? 8 : 10, width: "100%",
                  minHeight: minimalMode ? 30 : 44, // WCAG minimum touch target (normal mode)
                  padding: minimalMode ? "6px 8px" : "8px 12px", justifyContent: "flex-start", // constant in both states — the icon never moves
                  borderRadius: minimalMode ? 6 : 10, border: "none", cursor: "pointer",
                  fontSize: minimalMode ? 13 : 14, fontWeight: page === item.id ? 600 : 400,
                  background: navBg(page === item.id),
                  color: minimalMode ? T.text : (page === item.id ? col.primary : T.textMuted),
                  transition: "background 0.15s, color 0.15s", marginBottom: minimalMode ? 1 : 4, whiteSpace: "nowrap", overflow: "hidden",
                }}>
                  <span style={{ width: minimalMode ? 16 : 20, display: "flex", justifyContent: "center", flexShrink: 0 }}>
                    {minimalMode ? <TablerIcon id={item.id} size={16} color={page === item.id ? T.text : T.textMuted} /> : <NavIcon id={item.id} active={page === item.id} col={col} />}
                  </span>
                  {sidebarExpanded && <span style={{ animation: sidebarHovered && !minimalMode ? "fadeIn 0.15s ease" : "none" }}>{tr(item.label)}</span>}
                </button>
              ))}
            </div>
          ))}
        </nav>

        {/* Settings at bottom */}
        <div style={{ padding: minimalMode ? "8px 10px" : "8px 6px", borderTop: `1px solid ${T.border}`, flexShrink: 0 }}>
          {/* In Minimal mode, streak/level move down here as a quiet single line (matching
              the reference mockup) instead of sitting in the header as colorful chips. */}
          {minimalMode && (
            <div style={{ display: "flex", alignItems: "center", gap: 6, padding: "6px 8px 8px", color: T.textMuted, fontSize: 12 }}>
              <TablerIcon id="flame" size={13} color={T.textMuted} />
              <span className="stat-num">{streak} day streak</span>
              <span className="stat-num" style={{ marginLeft: "auto" }}>Lvl {level}</span>
            </div>
          )}
          <button onClick={() => navigate("settings")} title="Settings" {...navHover(page === "settings")} style={{
            display: "flex", alignItems: "center", gap: minimalMode ? 8 : 10, width: "100%",
            minHeight: minimalMode ? 30 : 44,
            padding: minimalMode ? "6px 8px" : "8px 10px", justifyContent: "flex-start", // constant in both states — the icon never moves
            borderRadius: minimalMode ? 6 : 8, border: "none", cursor: "pointer",
            background: navBg(page === "settings"),
            color: minimalMode ? T.text : (page === "settings" ? col.primary : T.textMuted),
            transition: "background 0.15s, color 0.15s", whiteSpace: "nowrap", overflow: "hidden",
          }}>
            <span style={{ width: minimalMode ? 16 : 20, display: "flex", justifyContent: "center", flexShrink: 0 }}>
              {minimalMode ? <TablerIcon id="settings" size={16} color={page === "settings" ? T.text : T.textMuted} /> : <SettingsIcon size={18} color={page === "settings" ? col.primary : T.textMuted} />}
            </span>
            {sidebarExpanded && <span style={{ fontSize: minimalMode ? 13 : 13, fontWeight: page === "settings" ? 600 : 400, animation: sidebarHovered && !minimalMode ? "fadeIn 0.15s ease" : "none" }}>{tr("Settings")}</span>}
          </button>
        </div>
      </aside>

      {/* ── MAIN ── */}
      <div style={{ flex: 1, display: "flex", flexDirection: "column", minWidth: 0, overflow: "hidden" }}>
        {/* Top bar */}
        <header style={{
          height: 56, display: "grid", gridTemplateColumns: isMobile ? "1fr auto" : "1fr auto 1fr", alignItems: "center", padding: isMobile ? "0 12px" : "0 20px", gap: 12,
          background: T.header, borderBottom: `1px solid ${T.border}`,
          flexShrink: 0, backdropFilter: minimalMode ? "none" : "blur(12px)",
        }}>
          {/* Left: hamburger (mobile) + breadcrumb — shows where the current page sits, Notion-style */}
          <div style={{ minWidth: 0, display: "flex", alignItems: "center", gap: 6, overflow: "hidden" }}>
            {isMobile && (
              <button onClick={() => setMobileNavOpen(true)} title="Menu" aria-label="Open navigation menu" style={{ display: "flex", flexDirection: "column", justifyContent: "center", gap: 4, width: 38, height: 38, marginRight: 2, padding: "0 9px", borderRadius: 9, background: "none", border: "none", cursor: "pointer", flexShrink: 0 }}>
                <span style={{ display: "block", height: 2, borderRadius: 2, background: T.text }} />
                <span style={{ display: "block", height: 2, borderRadius: 2, background: T.text }} />
                <span style={{ display: "block", height: 2, borderRadius: 2, background: T.text }} />
              </button>
            )}
            {(page === "home"
              ? [{ label: "Home", id: null }]
              : page === "study" && activeSet
                ? [{ label: "Home", id: "home" }, { label: "Sets", id: "library" }, { label: activeSet.title, id: null }]
                : [{ label: "Home", id: "home" }, { label: tr(PAGE_TITLES[page]) || page, id: null }]
            ).map((c, i, arr) => {
              const isLast = i === arr.length - 1;
              return (
                <span key={i} style={{ display: "flex", alignItems: "center", gap: 6, minWidth: isLast ? 0 : "auto", flexShrink: isLast ? 1 : 0 }}>
                  {i > 0 && <span style={{ color: T.textMuted, fontSize: 13 }}>/</span>}
                  {c.id ? (
                    <button onClick={c.onClick || (() => navigate(c.id))} style={{ background: "none", border: "none", cursor: "pointer", padding: 0, fontSize: 13, fontWeight: 500, color: T.textMuted }}>{tr(c.label)}</button>
                  ) : (
                    <span style={{ fontSize: 16, fontWeight: 800, color: minimalMode ? T.text : col.primary, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{tr(c.label)}</span>
                  )}
                </span>
              );
            })}
          </div>

          {/* Middle: your rarest earned badge — hover it to reveal every badge you've earned.
              A dedicated grid column, so it's genuinely centered and never overlaps anything.
              Minimal mode moves gamification chrome out of the header entirely (see sidebar). */}
          {!minimalMode && !isMobile && <RarestBadge earnedBadges={earnedBadges} navigate={navigate} col={col} T={T} />}
          {minimalMode && !isMobile && <div />}

          {/* Right: level, streak, notifications, profile */}
          <div style={{ display: "flex", alignItems: "center", gap: 12, justifyContent: "flex-end", minWidth: 0 }}>
            {!minimalMode && !isMobile && (<>
            {/* Level + XP — click to see full mastery breakdown on Progress */}
            <button onClick={() => navigate("progress")} title={`Level ${level} — ${xp} XP. Click for your progress.`} style={{ display: "flex", alignItems: "center", gap: 7, padding: "6px 12px", borderRadius: 20, background: isDark ? col.primary + "1a" : col.light, border: "none", cursor: "pointer", flexShrink: 0 }}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke={col.primary} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M12 3l2.6 5.6 6.1.6-4.6 4.1 1.3 6-5.4-3.1-5.4 3.1 1.3-6-4.6-4.1 6.1-.6L12 3z" /></svg>
              <span className="stat-num" style={{ fontSize: 12, fontWeight: 700, color: col.primary, whiteSpace: "nowrap" }}>Lvl {level}</span>
              <div style={{ width: 40, height: 4, borderRadius: 4, background: isDark ? "#ffffff22" : "#ffffffaa", overflow: "hidden" }}>
                <div style={{ width: `${xpInLevel}%`, height: "100%", background: col.primary, borderRadius: 4, transition: "width 0.5s" }} />
              </div>
            </button>

            {/* Daily streak — click for the streak reward path */}
            <button onClick={() => setStreakModalOpen(true)} title={`${streak} ${tr("day streak")}. Click for streak rewards.`} style={{ display: "flex", alignItems: "center", gap: 6, padding: "6px 12px", borderRadius: 20, background: isDark ? "#f9731622" : "#fff7ed", border: "none", cursor: "pointer", flexShrink: 0 }}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#f97316" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M12 2c1.2 3.5 4.6 4.9 4.6 8.6a4.6 4.6 0 1 1-9.2 0c0-2 .9-3.4 2.1-4.5.5 2.2 1.3 3.2 2.9 3.4C13 7 11.5 5 12 2z" /></svg>
              <span style={{ fontSize: 12, fontWeight: 700, color: "#f97316", whiteSpace: "nowrap" }}><span className="stat-num">{streak}</span> {tr("day streak")}</span>
            </button>
            </>)}

            {minimalMode && (
              <button onClick={() => setQuickSearchOpen(true)} title="Search (⌘K)" style={{ display: "flex", alignItems: "center", gap: 6, padding: "6px 10px", borderRadius: 6, background: "transparent", border: `1px solid ${T.border}`, cursor: "pointer", color: T.textMuted, fontSize: 13, flexShrink: 0 }}>
                <TablerIcon id="search" size={14} color={T.textMuted} />
                Search
              </button>
            )}

            <NotificationBell notifications={notifications} setNotifications={setNotifications} col={col} isDark={isDark} T={T} />
            {(() => { const av = AVATARS.find(a => a.id === avatar) || AVATARS[0]; return (
              <button onClick={() => navigate("settings")} title="Profile" style={minimalMode ? {
                width: 24, height: 24, borderRadius: "50%", background: isDark ? "#ffffff14" : "#F7F7F5", border: "none", cursor: "pointer",
                display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0, fontSize: 11, fontWeight: 600, color: T.text,
              } : { width: 36, height: 36, borderRadius: "50%", background: "#fff", border: `2.5px solid ${av.color}`, cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0, boxShadow: "var(--sh-sm)", overflow: "hidden", padding: 0 }}>
                {minimalMode ? (userName || "?").slice(0, 1).toUpperCase() : <AvatarGlyph id={av.id} size={30} color="#15212e" />}
              </button>
            ); })()}
          </div>
        </header>

        <QuickSearch open={quickSearchOpen} onClose={() => setQuickSearchOpen(false)} navGroups={navGroups} sets={sets} navigate={navigate} setActiveSet={setActiveSet} setStudyMode={setStudyMode} col={col} T={T} />

        {/* Page content */}
        <main className="fm-main" style={{ flex: 1, overflowY: "auto", padding: 0 }}>
          {page === "study" && pages.study ? pages.study : pages[page] || pages.home}
        </main>
      </div>

      {/* Tutor quick-access panel — a floating card over whatever page is open (Notion-
          style peek panel: inset from the edges, not a full-height sidebar), for a quick
          question without leaving what you're doing. Separate from the full Tutor
          page (reachable from the sidebar/home, like any other page). */}
      {tutorPanelRendered && (
        <div ref={tutorPanelRef} style={{
          position: "fixed", zIndex: 320,
          ...(isMobile
            ? { top: 0, left: 0, right: 0, bottom: 0, width: "auto", height: "auto" }
            : tutorPanelRect
            ? { top: tutorPanelRect.top, left: tutorPanelRect.left, width: tutorPanelRect.width, height: tutorPanelRect.height }
            : { top: 16, bottom: 16, right: 16, width: "min(400px, calc(100vw - 32px))" }),
          animation: tutorPanelClosing ? "panelOut 0.4s cubic-bezier(.32,0,.67,0) both" : "panelIn 0.28s cubic-bezier(.22,.61,.36,1) both",
          transition: (tutorDragging || tutorResizing) ? "none" : undefined,
        }}>
          {/* Side handle — a clear "push this away" arrow pointing the direction the panel
              slides when it closes. Solid brand color (not a neutral surface tone), since it
              sits outside the panel over the page background and needs to actually stand out.
              Lives OUTSIDE the overflow:hidden card below (a sibling, not a child) — it was
              previously clipped and invisible because it sat outside that card's own bounds.
              Desktop-only: on mobile the panel is full-screen, so there's no page background
              beside it for a tab to sit on — the in-card × close button below covers it. */}
          {!isMobile && (
          <button onClick={() => setTutorOpen(false)} title="Push the panel away" style={{
            position: "absolute", top: "50%", left: -28, transform: "translateY(-50%)", zIndex: 5,
            width: 28, height: 68, borderRadius: "14px 0 0 14px", background: col.primary, border: "none",
            cursor: "pointer", color: "#fff", display: "flex", alignItems: "center", justifyContent: "center", boxShadow: "var(--sh-lift)",
            transition: "width 0.15s, filter 0.15s",
          }}>
            <svg width="15" height="15" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M2 7h10M8 3l4 4-4 4" /></svg>
          </button>
          )}

          {/* Card: rounded corners + clipping live here, not on the outer positioned wrapper.
              data-drop-tutor marks this as a drop target — dragging a Bin file (or a
              multi-selection) here attaches it instead of filing it into a folder. Full-bleed,
              square corners on mobile since the wrapper is already the whole screen. */}
          <div data-drop-tutor style={{
            position: "absolute", inset: 0, background: bgOpt.hex, borderRadius: isMobile ? 0 : 20, boxShadow: isMobile ? "none" : "var(--sh-lg)",
            border: isMobile ? "none" : `1px solid ${T.border}`, display: "flex", flexDirection: "column", overflow: "hidden",
          }}>
            {/* Drag zone — the full top bar (not just a small handle), since a tiny 40px target
                was hard to grab reliably. Sits below the nav/close buttons in z-order (z-index
                5) so those stay clickable over it, and above the chat content beneath. The grip
                dash is purely decorative — the whole bar is the real hit target. Dragging is a
                desktop-only affordance (there's nowhere to drag a full-screen mobile panel to),
                so the pointer handlers are only attached when !isMobile — otherwise this bar's
                touchAction:none would swallow the touch that should scroll the chat beneath it. */}
            <div
              {...(!isMobile ? { onPointerDown: startTutorPanelDrag, onPointerMove: moveTutorPanelDrag, onPointerUp: endTutorPanelDrag, onPointerCancel: endTutorPanelDrag } : {})}
              title={isMobile ? undefined : "Drag to move"}
              style={{
                position: "absolute", top: 0, left: 0, right: 0, height: 40, zIndex: 4,
                display: "flex", alignItems: "center", justifyContent: "center",
                cursor: isMobile ? "default" : (tutorDragging ? "grabbing" : "grab"), touchAction: isMobile ? "auto" : "none",
              }}
            >
              {!isMobile && <div style={{ width: 34, height: 4, borderRadius: 2, background: isDark ? "#ffffff2a" : "#00000018" }} />}
            </div>
            <div style={{ position: "absolute", top: 12, right: 12, zIndex: 5, display: "flex", gap: 6 }}>
              <button onClick={() => navigate("tutor")} title="Open in the Tutor tab" style={{
                width: 30, height: 30, borderRadius: "50%", background: isDark ? "#ffffff1a" : "#00000010", border: "none", cursor: "pointer",
                color: T.textMuted, display: "flex", alignItems: "center", justifyContent: "center",
              }}>
                <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M6.5 2H2.5a1 1 0 0 0-1 1v9.5a1 1 0 0 0 1 1H12a1 1 0 0 0 1-1V9" /><path d="M9 2h4.5v4.5M13.3 2.7L7.5 8.5" /></svg>
              </button>
              <button onClick={() => setTutorOpen(false)} title="Close" style={{
                width: 30, height: 30, borderRadius: "50%", background: isDark ? "#ffffff1a" : "#00000010", border: "none", cursor: "pointer",
                color: T.textMuted, fontSize: 17, lineHeight: 1, display: "flex", alignItems: "center", justifyContent: "center",
              }}>×</button>
            </div>
            <TutorPage
              messages={activeTutorMessages} setMessages={setActiveTutorMessages}
              chats={tutorChats} activeChatId={activeTutorChatId} onNewChat={newTutorChat} onSwitchChat={setActiveTutorChatId} onDeleteChat={deleteTutorChat} onDeleteAllChats={deleteAllTutorChats} onRenameChat={renameTutorChat}
              sets={sets} setSets={setSets} folders={folders} folderColors={folderColors} onOpenFolder={openFolderFromTutor} onNavigate={navigateFromTutor} onCreateEvent={createEventsFromTutor} onEditEvent={editEventFromTutor} onDeleteEvent={deleteEventFromTutor} onStartStudy={startStudyFromTutor} onUndo={undoLastTutorAction} onFlipCard={flipCardFromTutor}
              binFiles={binFiles} testEvents={testEvents} dismissedTestReminders={dismissedTestReminders} onDismissTestReminder={dismissTestReminder} xp={xp} level={level}
              streak={streak} streakFreezes={streakFreezes} earnedBadges={earnedBadges} userName={userName}
              initialPrompt={tutorPrompt} clearPrompt={() => setTutorPrompt(null)}
              notes={notes} setNotes={setNotes} attachedNoteId={tutorNoteId} clearAttachedNote={() => setTutorNoteId(null)}
              attachedFileId={tutorFileId} clearAttachedFile={() => setTutorFileId(null)}
              inPanel currentContext={tutorContext}
              {...sharedProps}
            />
          </div>

          {/* Drag zones along the left/right/bottom edges too — grab any side of the frame to
              move the panel, not just the top bar. Kept clear of the bottom-right corner (26px)
              so it doesn't fight the resize handle sitting there. Same z-index as the top bar:
              above the card's content, below the nav/close buttons and the resize handle. */}
          {/* Edge drag strips + resize handle are desktop-only — there's nothing to drag or
              resize a full-screen mobile panel to/into, and these touchAction:none strips
              would otherwise block edge-swipe scrolling on a phone. */}
          {!isMobile && (<>
          <div onPointerDown={startTutorPanelDrag} onPointerMove={moveTutorPanelDrag} onPointerUp={endTutorPanelDrag} onPointerCancel={endTutorPanelDrag}
            style={{ position: "absolute", top: 0, bottom: 0, left: 0, width: 10, zIndex: 4, cursor: tutorDragging ? "grabbing" : "grab", touchAction: "none" }} />
          <div onPointerDown={startTutorPanelDrag} onPointerMove={moveTutorPanelDrag} onPointerUp={endTutorPanelDrag} onPointerCancel={endTutorPanelDrag}
            style={{ position: "absolute", top: 0, right: 0, width: 10, height: "calc(100% - 26px)", zIndex: 4, cursor: tutorDragging ? "grabbing" : "grab", touchAction: "none" }} />
          <div onPointerDown={startTutorPanelDrag} onPointerMove={moveTutorPanelDrag} onPointerUp={endTutorPanelDrag} onPointerCancel={endTutorPanelDrag}
            style={{ position: "absolute", bottom: 0, left: 0, right: 26, height: 10, zIndex: 4, cursor: tutorDragging ? "grabbing" : "grab", touchAction: "none" }} />

          {/* Resize handle — bottom-right corner, drag to resize width/height (top-left stays put).
              Lives outside the card's overflow:hidden, same as the side handle above. */}
          <div
            onPointerDown={startTutorPanelResize}
            onPointerMove={moveTutorPanelResize}
            onPointerUp={endTutorPanelResize}
            onPointerCancel={endTutorPanelResize}
            title="Drag to resize"
            style={{
              position: "absolute", bottom: -2, right: -2, zIndex: 6,
              width: 22, height: 22, cursor: "nwse-resize", touchAction: "none",
              display: "flex", alignItems: "flex-end", justifyContent: "flex-end", padding: 5,
            }}
          >
            <svg width="10" height="10" viewBox="0 0 10 10" fill="none">
              <path d="M9 1L1 9M9 5L5 9" stroke={isDark ? "#ffffff55" : "#00000033"} strokeWidth="1.4" strokeLinecap="round" />
            </svg>
          </div>
          </>)}
        </div>
      )}

      {/* Floating quick-access button — opens the panel above from anywhere except the tutor page
          itself. A labeled pill instead of a bare icon circle, so its purpose is obvious at a glance.
          Stays in this one fixed spot always (never duplicated elsewhere) — if a Bin file's viewer
          is open when clicked, it attaches that file instead of opening an empty chat. Sits above
          modals (which are z-index 300) so it's still reachable while a file viewer is open. */}
      {/* Hidden on phones — the floating pill eats scarce screen space there; the Tutor
          is still reachable from the sidebar drawer. Kept on desktop. */}
      {tutorBubbleRendered && !isMobile && (
        <button onClick={() => { if (soundOn) playSound("nav"); viewingBinFileId ? askTutorInPanel(viewingBinFileId) : setTutorOpen(true); }} title={viewingBinFileId ? "Ask the Tutor about this file" : "Tutor — quick access"} style={{
          position: "fixed", bottom: 24, right: 24, height: 60, padding: "0 22px 0 18px", borderRadius: 30,
          background: `linear-gradient(135deg, ${col.primary}, ${col.primary}aa)`, color: "#fff", border: "none",
          cursor: "pointer", display: "flex", alignItems: "center", gap: 10,
          boxShadow: "var(--sh-lift)", zIndex: 310,
          animation: `${tutorBubbleClosing ? "bubbleOut" : "bubbleIn"} 0.18s cubic-bezier(.34,1.56,.64,1) both`,
        }}>
          {/* viewBox centers the glyph in the button — without it, the raw path coordinates
              render flush to the top-left of the svg's box instead of centered within it. */}
          <svg width="26" height="26" viewBox="0 0 18 19" fill="none" stroke="#fff" strokeWidth="2" strokeLinecap="round"><circle cx="9" cy="6" r="4"/><path d="M2 17c0-3.3 3.1-6 7-6s7 2.7 7 6"/><path d="M9 10v2M7 12h4"/></svg>
          <span style={{ fontSize: 14, fontWeight: 700, whiteSpace: "nowrap" }}>{viewingBinFileId ? "Ask about this file" : "Ask Tutor"}</span>
        </button>
      )}

      <StreakModal open={streakModalOpen} streak={streak} streakFreezes={streakFreezes} col={col} isDark={isDark} T={T} onClose={() => setStreakModalOpen(false)} />

      {/* First-run welcome gate, then the guided walkthrough. */}
      {tourIntro && (
        <TourIntro col={col} isDark={isDark} onYes={beginTour} onNo={declineTour} />
      )}
      {tourIndex !== null && (
        <TourOverlay
          index={tourIndex} col={col} isDark={isDark} T={T}
          onNext={tourNext}
          onBack={tourBack}
          onFinish={finishTour}
        />
      )}

      {/* Toast */}
      <ToastStack notifications={toasts} isDark={isDark} col={col} />
      {/* Sync-status pill — the one bit of state the user can't afford to lose silently.
          loadFailed: we never got a trustworthy baseline, so the only safe action is Reload
          (a save-retry here could overwrite real cloud data with an empty session).
          saveError: baseline is good and a local copy is kept, so Retry just re-syncs. */}
      {(loadFailed || saveError) && account && (
        <div style={{ position: "fixed", left: 16, bottom: 16, zIndex: 9999, display: "flex", alignItems: "center", gap: 10, background: isDark ? "#3b1d1d" : "#fef2f2", color: isDark ? "#fecaca" : "#b91c1c", border: `1px solid ${isDark ? "#7f1d1d" : "#fecaca"}`, borderRadius: 12, padding: "10px 14px", fontSize: 13, fontWeight: 600, boxShadow: "0 8px 24px rgba(0,0,0,0.18)", maxWidth: "min(360px, calc(100vw - 32px))" }}>
          {loadFailed ? (
            <>
              <span>⚠️ Couldn't load your latest progress. Don't make changes — reload to try again.</span>
              <button onClick={() => window.location.reload()} style={{ flexShrink: 0, background: isDark ? "#7f1d1d" : "#b91c1c", color: "#fff", border: "none", borderRadius: 8, padding: "6px 12px", fontSize: 12, fontWeight: 700, cursor: "pointer" }}>Reload</button>
            </>
          ) : (
            <>
              <span>⚠️ Saved on this device but not synced to the cloud yet. Your copy is safe.</span>
              <button onClick={() => { if (account && lastBlobRef.current) saveUserData(account.id, lastBlobRef.current); }} style={{ flexShrink: 0, background: isDark ? "#7f1d1d" : "#b91c1c", color: "#fff", border: "none", borderRadius: 8, padding: "6px 12px", fontSize: 12, fontWeight: 700, cursor: "pointer" }}>Retry</button>
            </>
          )}
        </div>
      )}
      <BadgePopup badge={badgePopup} onClose={() => setBadgePopup(null)} onView={() => { setBadgePopup(null); navigate("badges"); }} col={col} isDark={isDark} T={T} />
      <ConfirmModal confirm={confirmDialog} onCancel={() => setConfirmDialog(null)} onConfirm={(dontAsk) => { trackEvent("delete_confirmed", { kind: confirmDialog?.kind }); confirmDialog?.onConfirm(); if (dontAsk && confirmDialog?.kind) skipConfirmKind(confirmDialog.kind); setConfirmDialog(null); }} T={T} isDark={isDark} />
    </div>
    </MobileModeContext.Provider>
    </LatexModeContext.Provider>
    </DarkModeContext.Provider>
    </MinimalModeContext.Provider>
  );
}

const PAGE_TITLES = {
  home: "Home", library: "Library", createSet: "Create Set", bin: "Resource Bin",
  calendar: "Calendar", tutor: "Tutor", explore: "Explore", notes: "Notes",
  progress: "Progress", badges: "Badges", settings: "Settings",
  study: "Study",
};

// ── SVG icons (no emoji) ──
// Tabler Icons (webfont, loaded in layout.tsx) — Minimal mode's icon set, matching the
// reference mockup, instead of the hand-drawn inline SVGs the rest of the app uses.
const TABLER_ICON_MAP = {
  home: "ti-home", explore: "ti-compass", calendar: "ti-calendar", tutor: "ti-message-circle",
  library: "ti-books", bin: "ti-folder", notes: "ti-notes", badges: "ti-award",
  progress: "ti-chart-line", settings: "ti-settings", search: "ti-search", bell: "ti-bell",
  flame: "ti-flame", flashcards: "ti-cards", plus: "ti-plus", star: "ti-star", chevron: "ti-chevron-right",
};
function TablerIcon({ id, size = 16, color = "currentColor", style }) {
  return <i className={`ti ${TABLER_ICON_MAP[id] || "ti-circle"}`} style={{ fontSize: size, color, lineHeight: 1, ...style }} aria-hidden="true" />;
}

function NavIcon({ id, active, col }) {
  const c = active ? col.primary : "currentColor";
  const icons = {
    home:     <svg width="18" height="18" fill="none" stroke={c} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M3 9.5L9 3l6 6.5"/><path d="M5 8v8h3v-4h2v4h3V8"/></svg>,
    explore:  <svg width="18" height="18" fill="none" stroke={c} strokeWidth="2" strokeLinecap="round"><circle cx="9" cy="9" r="7"/><polygon points="12,6 7,9 10,14 15,11" fill={c} stroke="none"/></svg>,
    calendar: <svg width="18" height="18" fill="none" stroke={c} strokeWidth="2" strokeLinecap="round"><rect x="2" y="3" width="14" height="14" rx="2"/><path d="M5 1v4M11 1v4M2 8h14"/></svg>,
    tutor:    <svg width="18" height="18" viewBox="0 0 18 19" fill="none" stroke={c} strokeWidth="2" strokeLinecap="round"><circle cx="9" cy="6" r="4"/><path d="M2 17c0-3.3 3.1-6 7-6s7 2.7 7 6"/><path d="M9 10v2M7 12h4"/></svg>,
    focus:    <svg width="18" height="18" fill="none" stroke={c} strokeWidth="2" strokeLinecap="round"><circle cx="9" cy="9" r="7"/><path d="M9 5v4l3 3"/></svg>,
    library:  <svg width="18" height="18" fill="none" stroke={c} strokeWidth="2" strokeLinecap="round"><rect x="2" y="3" width="4" height="12" rx="1"/><rect x="8" y="3" width="4" height="12" rx="1"/><rect x="14" y="3" width="2" height="12" rx="1"/></svg>,
    bin:      <svg width="18" height="18" fill="none" stroke={c} strokeWidth="2" strokeLinecap="round"><rect x="2" y="5" width="14" height="11" rx="2"/><path d="M1 5h14M6 5V3h4v2"/></svg>,
    notes:    <svg width="18" height="18" fill="none" stroke={c} strokeWidth="2" strokeLinecap="round"><rect x="3" y="2" width="12" height="14" rx="2"/><path d="M6 6h6M6 9h6M6 12h4"/></svg>,
    snap:     <svg width="18" height="18" fill="none" stroke={c} strokeWidth="2" strokeLinecap="round"><rect x="2" y="5" width="14" height="11" rx="2"/><circle cx="9" cy="11" r="3"/><path d="M6 5l1.5-2h3L12 5"/></svg>,
    badges:   <svg width="18" height="18" fill="none" stroke={c} strokeWidth="2" strokeLinecap="round"><polygon points="9,2 11.4,7 17,7.6 12.8,11.5 14,17 9,14.3 4,17 5.2,11.5 1,7.6 6.6,7"/></svg>,
    progress: <svg width="18" height="18" fill="none" stroke={c} strokeWidth="2" strokeLinecap="round"><polyline points="2,14 6,9 10,11 14,5"/><path d="M2 16h14"/></svg>,
  };
  return icons[id] || <div style={{ width: 18, height: 18, borderRadius: 4, background: c, opacity: 0.5 }} />;
}
function SettingsIcon({ size = 18, color = "currentColor" }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
    </svg>
  );
}

// ── Notification bell ──
// Rarity ordering for picking the rarest badge (colors come from RARITY_COLORS).
const RARITY_RANK = { common: 0, rare: 1, epic: 2, legendary: 3, mythical: 4 };

// Top-bar widget: shows your single rarest earned badge; hover reveals all of them.
function RarestBadge({ earnedBadges, navigate, col, T }) {
  const [open, setOpen] = useState(false);
  const { rendered, closing } = useExitAnimation(open, 150);
  const earned = BADGES.filter(b => earnedBadges.includes(b.id));
  // The header carries a backdrop-filter blur, which — like a transform or filter — creates its
  // own stacking context. That traps this popover's z-index inside the header, so it always
  // rendered *behind* the actual page content below (a later, also-stacking-context sibling),
  // no matter how high the z-index went. Portaling straight to <body> (same fix already used for
  // the Resource Bin's "Generate" menu, see that comment) escapes the trap entirely.
  const [pos, setPos] = useState({ top: 0, left: 0 });
  const wrapRef = useRef(null);
  const openDropdown = () => {
    const r = wrapRef.current?.getBoundingClientRect();
    if (r) setPos({ top: r.bottom, left: r.left + r.width / 2 });
    setOpen(true);
  };

  // Keep the middle grid column occupied even with no badges, so the header stays balanced.
  if (!earned.length) {
    return (
      <button onClick={() => navigate("badges")} title="No badges yet — click to see how to earn them." style={{ justifySelf: "center", width: 36, height: 36, borderRadius: "50%", background: "transparent", border: `1.5px dashed ${T.textMuted}`, cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", color: T.textMuted, padding: 0 }}>
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M12 2l2.6 5.6 6.1.6-4.6 4.1 1.3 6-5.4-3.1-5.4 3.1 1.3-6-4.6-4.1 6.1-.6L12 2z" /></svg>
      </button>
    );
  }

  // Rarest first; ties broken by higher XP.
  const sorted = [...earned].sort((a, b) => (RARITY_RANK[b.rarity] - RARITY_RANK[a.rarity]) || (b.xp - a.xp));
  const rarest = sorted[0];
  const rc = RARITY_COLORS[rarest.rarity] || col.primary;
  return (
    <div ref={wrapRef} style={{ position: "relative", justifySelf: "center", flexShrink: 0 }} onMouseEnter={openDropdown} onMouseLeave={() => setOpen(false)}>
      <button onClick={() => navigate("badges")} title={`Rarest: ${rarest.name} · ${rarest.rarity}. Hover to see all.`} style={{ width: 36, height: 36, borderRadius: "50%", background: `linear-gradient(135deg, ${rc}33, ${rc}14)`, border: `2px solid ${rc}`, cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", color: rc, padding: 0 }}>
        <BadgeIcon id={rarest.id} color="currentColor" size={20} />
      </button>
      {rendered && createPortal(
        <div onMouseEnter={openDropdown} onMouseLeave={() => setOpen(false)} style={{ position: "fixed", top: pos.top, left: pos.left, transform: "translateX(-50%)", zIndex: 9999, width: 236, paddingTop: 8 }}>
          <div style={{ background: T.surface, border: `1px solid ${T.border}`, borderRadius: 14, padding: 12, boxShadow: "0 12px 34px rgba(0,0,0,0.22)", transformOrigin: "top center", animation: `${closing ? "dropOut" : "dropIn"} 0.15s ease both`, userSelect: "none", WebkitUserSelect: "none" }}>
            <div style={{ fontSize: 11, fontWeight: 800, letterSpacing: "0.06em", textTransform: "uppercase", color: T.textMuted, marginBottom: 9 }}>Your badges · {earned.length}</div>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(5, 1fr)", gap: 9 }}>
              {sorted.map(b => { const c = RARITY_COLORS[b.rarity] || col.primary; return (
                <div key={b.id} title={`${b.name} · ${b.rarity}`} style={{ width: 36, height: 36, borderRadius: "50%", background: `linear-gradient(135deg, ${c}33, ${c}14)`, border: `1.5px solid ${c}`, display: "flex", alignItems: "center", justifyContent: "center", color: c }}>
                  <BadgeIcon id={b.id} color="currentColor" size={18} />
                </div>
              ); })}
            </div>
          </div>
        </div>,
        document.body
      )}
    </div>
  );
}

function NotificationBell({ notifications, setNotifications, col, isDark, T }) {
  const [open, setOpen] = useState(false);
  const { rendered, closing } = useExitAnimation(open, 150);
  const ref = useRef();
  useEffect(() => {
    const h = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    document.addEventListener("mousedown", h); return () => document.removeEventListener("mousedown", h);
  }, []);
  return (
    <div ref={ref} style={{ position: "relative" }}>
      <button onClick={() => setOpen(!open)} title="Notifications" style={{ background: "none", border: "none", cursor: "pointer", padding: 6, position: "relative", color: T.textMuted, display: "flex", alignItems: "center" }}>
        <svg width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M9 2a6 6 0 016 6v3l1.5 3H1.5L3 11V8a6 6 0 016-6z"/><path d="M7 17a2 2 0 004 0"/></svg>
        {notifications.length > 0 && <span style={{ position: "absolute", top: 4, right: 4, width: 8, height: 8, background: "#ef4444", borderRadius: "50%" }} />}
      </button>
      {rendered && (
        <div style={{ position: "absolute", right: 0, top: "calc(100% + 8px)", width: 290, background: T.surface, border: `1px solid ${T.border}`, borderRadius: 12, boxShadow: "0 8px 30px rgba(0,0,0,0.2)", zIndex: 200, overflow: "hidden", transformOrigin: "top right", animation: `${closing ? "dropOut" : "dropIn"} 0.15s ease both` }}>
          <div style={{ padding: "12px 16px", borderBottom: `1px solid ${T.border}`, display: "flex", justifyContent: "space-between" }}>
            <span style={{ fontWeight: 600, fontSize: 13, color: T.text }}>Notifications</span>
            <button onClick={() => setNotifications([])} style={{ background: "none", border: "none", cursor: "pointer", color: T.textMuted, fontSize: 11 }}>Clear all</button>
          </div>
          <div style={{ maxHeight: 300, overflowY: "auto" }}>
            {notifications.length === 0
              ? <div style={{ padding: "20px 16px", textAlign: "center", color: T.textMuted, fontSize: 13 }}>No notifications</div>
              : notifications.map(n => (
                <div key={n.id} style={{ padding: "10px 16px", borderBottom: `1px solid ${T.border}`, display: "flex", justifyContent: "space-between", fontSize: 13, color: T.text }}>
                  <span>{n.msg}</span>
                  <button onClick={() => setNotifications(prev => prev.filter(x => x.id !== n.id))} style={{ background: "none", border: "none", cursor: "pointer", color: T.textMuted, marginLeft: 8 }}>×</button>
                </div>
              ))
            }
          </div>
        </div>
      )}
    </div>
  );
}

function BadgePopup({ badge, onClose, onView, col, isDark, T }) {
  const minimal = useContext(MinimalModeContext);
  const { rendered, closing } = useExitAnimation(!!badge, 350);
  // Keep the last badge around while the exit animation plays, since `badge` itself
  // goes null the instant the parent starts closing this. `badge || lastBadge` shows the
  // new one immediately (no effect needed for that), and lastBadge (committed in an
  // effect, never mutated during render) covers the frames where badge has gone null.
  const [lastBadge, setLastBadge] = useState(badge);
  useEffect(() => { if (badge) setLastBadge(badge); }, [badge]);
  const b = badge || lastBadge;
  if (!rendered || !b) return null;
  const rc = { common: "#94a3b8", rare: "#3b82f6", epic: "#a855f7", legendary: "#f59e0b", mythical: "#db2777" }[b.rarity] || col.primary;
  return (
    <div style={{ position: "fixed", right: 20, top: 80, zIndex: 60, width: 300, maxWidth: "calc(100vw - 40px)", animation: `${closing ? "badgeOut" : "badgeIn"} ${closing ? "0.3s" : "0.5s"} cubic-bezier(.16,1,.3,1) both` }}>
      <div className="card" style={{ background: T.surface, borderRadius: 16, padding: 14, display: "flex", alignItems: "center", gap: 13, boxShadow: `0 16px 44px ${rc}44, 0 6px 18px rgba(0,0,0,0.18)`, border: `1px solid ${rc}55`, userSelect: "none", WebkitUserSelect: "none" }}>
        <div style={{ width: 48, height: 48, borderRadius: "50%", flexShrink: 0, display: "flex", alignItems: "center", justifyContent: "center", background: `linear-gradient(135deg, ${rc}33, ${rc}14)`, boxShadow: `0 0 0 3px ${rc}22`, color: rc, animation: minimal ? "none" : "badgePulse 1.4s ease-in-out infinite" }}>
          <BadgeIcon id={b.id} color="currentColor" size={26} />
        </div>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: 10, fontWeight: 800, letterSpacing: "0.08em", textTransform: "uppercase", color: rc }}>Badge unlocked</div>
          <div style={{ fontSize: 14, fontWeight: 800, color: T.text, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{b.name}</div>
          <div style={{ fontSize: 11, color: T.textMuted, textTransform: "capitalize" }}>{b.rarity} · +{b.xp} XP</div>
        </div>
        <div style={{ display: "flex", flexDirection: "column", gap: 4, flexShrink: 0 }}>
          <button onClick={onView} style={{ padding: "5px 10px", background: rc, color: "#fff", border: "none", borderRadius: 8, cursor: "pointer", fontSize: 11, fontWeight: 700 }}>View</button>
          <button onClick={onClose} style={{ padding: "3px 10px", background: "transparent", color: T.textMuted, border: "none", cursor: "pointer", fontSize: 11 }}>Dismiss</button>
        </div>
      </div>
    </div>
  );
}

// Streak reward path — a gamified milestone track (think Brawl Stars' Star Park) you can
// click into from the streak chip in the header. Shows current streak, Streak Freezes
// (auto-cover one missed day), and progress along STREAK_REWARDS.
// Minimal mode's Cmd+K trigger — a real filtered jump-to (pages + study sets), not a
// decorative search box that does nothing.
function QuickSearch({ open, onClose, navGroups, sets, navigate, setActiveSet, setStudyMode, col, T }) {
  const [q, setQ] = useState("");
  const [sel, setSel] = useState(0);
  const inputRef = useRef(null);
  useEffect(() => { if (open) { setQ(""); setSel(0); setTimeout(() => inputRef.current?.focus(), 10); } }, [open]);

  const query = q.trim().toLowerCase();
  const pageItems = navGroups.flatMap(g => g.items).filter(it => !query || it.label.toLowerCase().includes(query));
  const setItems = sets.filter(s => !query || s.title.toLowerCase().includes(query)).slice(0, 6);

  const goPage = (id) => { navigate(id); onClose(); };
  const goSet = (s) => { setActiveSet(s); setStudyMode(null); navigate("library"); onClose(); };

  // One flat list of the selectable rows, in render order, so the keyboard can drive them.
  const rows = [
    ...pageItems.map(it => ({ run: () => goPage(it.id) })),
    ...setItems.map(s => ({ run: () => goSet(s) })),
  ];
  // Keep the highlight in range as results shrink under a narrowing query.
  useEffect(() => { setSel(s => (s > rows.length - 1 ? Math.max(0, rows.length - 1) : s)); }, [rows.length]);

  if (!open) return null;

  const onKey = (e) => {
    if (e.key === "ArrowDown") { e.preventDefault(); setSel(i => Math.min(rows.length - 1, i + 1)); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setSel(i => Math.max(0, i - 1)); }
    else if (e.key === "Enter") { e.preventDefault(); rows[sel]?.run(); }
  };
  const rowStyle = (active) => ({ display: "flex", alignItems: "center", gap: 8, width: "100%", padding: "8px 10px", background: active ? T.surface2 : "transparent", border: "none", cursor: "pointer", borderRadius: 6, fontSize: 13, color: T.text, textAlign: "left" });

  return (
    <div onClick={onClose} style={{ position: "fixed", inset: 0, zIndex: 500, background: "rgba(0,0,0,0.45)", display: "flex", alignItems: "flex-start", justifyContent: "center", paddingTop: "12vh" }}>
      <div onClick={e => e.stopPropagation()} style={{ width: "min(480px, 92vw)", background: T.surface, border: `1px solid ${T.border}`, borderRadius: 12, boxShadow: "var(--sh-lg)", overflow: "hidden" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "12px 14px", borderBottom: `1px solid ${T.border}` }}>
          <TablerIcon id="search" size={16} color={T.textMuted} />
          <input ref={inputRef} value={q} onChange={e => setQ(e.target.value)} onKeyDown={onKey} placeholder="Jump to a page or study set..." style={{ flex: 1, border: "none", outline: "none", fontSize: 14, background: "transparent", color: T.text }} />
          <span style={{ fontSize: 11, color: T.textMuted }}>Esc</span>
        </div>
        <div style={{ maxHeight: "50vh", overflowY: "auto", padding: 6 }}>
          {pageItems.length > 0 && (
            <div style={{ padding: "4px 8px", fontSize: 11, color: T.textMuted, fontWeight: 600 }}>Pages</div>
          )}
          {pageItems.map((it, i) => (
            <button key={it.id} onClick={() => goPage(it.id)} onMouseEnter={() => setSel(i)} style={rowStyle(sel === i)}>
              <TablerIcon id={it.id} size={15} color={T.textMuted} />
              {it.label}
            </button>
          ))}
          {setItems.length > 0 && (
            <div style={{ padding: "8px 8px 4px", fontSize: 11, color: T.textMuted, fontWeight: 600 }}>Study sets</div>
          )}
          {setItems.map((s, j) => {
            const idx = pageItems.length + j;
            return (
              <button key={s.id} onClick={() => goSet(s)} onMouseEnter={() => setSel(idx)} style={rowStyle(sel === idx)}>
                <TablerIcon id="library" size={15} color={T.textMuted} />
                <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{s.title}</span>
                <span style={{ fontSize: 11, color: T.textMuted }}>{s.cards.length} cards</span>
              </button>
            );
          })}
          {!pageItems.length && !setItems.length && (
            <div style={{ padding: "16px 10px", fontSize: 13, color: T.textMuted, textAlign: "center" }}>No matches</div>
          )}
        </div>
      </div>
    </div>
  );
}

function StreakModal({ open, streak, streakFreezes, col, isDark, T, onClose }) {
  const { rendered, closing } = useExitAnimation(open, 200);
  if (!rendered) return null;
  const totalClaimed = STREAK_REWARDS.filter(r => streak >= r.days).length;
  const trackProgressPct = Math.min(100, (totalClaimed / STREAK_REWARDS.length) * 100);
  return (
    <div onClick={onClose} style={{ position: "fixed", inset: 0, zIndex: 400, background: "rgba(0,0,0,0.55)", display: "flex", alignItems: "center", justifyContent: "center", padding: 20, animation: `${closing ? "backdropOut" : "backdropIn"} 0.2s ease both` }}>
      <div onClick={e => e.stopPropagation()} style={{ width: "min(600px, 100%)", maxHeight: "85vh", overflowY: "auto", background: T.surface, border: `1px solid ${T.border}`, borderRadius: 24, padding: 26, boxShadow: "var(--sh-lg)", animation: `${closing ? "modalOut" : "modalIn"} 0.22s cubic-bezier(.22,.61,.36,1) both` }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: 6 }}>
          <div>
            <div style={{ fontWeight: 700, fontSize: 20, color: T.text }}>Streak Rewards</div>
            <div style={{ fontSize: 12, color: T.textMuted, marginTop: 2 }}>Study every day to climb the path and unlock rewards.</div>
          </div>
          <button onClick={onClose} style={{ background: "none", border: "none", cursor: "pointer", color: T.textMuted, fontSize: 20, lineHeight: 1, padding: 4 }}>×</button>
        </div>

        <div style={{ display: "flex", gap: 12, margin: "18px 0 16px" }}>
          <div style={{ flex: 1, background: isDark ? "#f9731622" : "#fff7ed", borderRadius: 16, padding: 16, textAlign: "center" }}>
            <svg width="26" height="26" viewBox="0 0 18 19" fill="none" stroke="#f97316" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{ margin: "0 auto 6px" }}><path d="M9 1c1 3 4 4.4 4 7.7a4 4 0 1 1-8 0c0-1.8.8-3 1.9-4 .4 2 1.1 2.9 2.6 3C10.7 6 9.4 4 9 1z" /></svg>
            <div className="stat-num" style={{ fontWeight: 800, fontSize: 22, color: "#f97316" }}>{streak}</div>
            <div style={{ fontSize: 11, color: T.textMuted }}>day streak</div>
          </div>
          <div style={{ flex: 1, background: isDark ? "#38bdf822" : "#f0f9ff", borderRadius: 16, padding: 16, textAlign: "center" }}>
            <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="#38bdf8" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{ margin: "0 auto 6px" }}><path d="M12 2v20M4.5 6.5l15 11M19.5 6.5l-15 11M2 12h20" /></svg>
            <div className="stat-num" style={{ fontWeight: 800, fontSize: 22, color: "#38bdf8" }}>{streakFreezes}</div>
            <div style={{ fontSize: 11, color: T.textMuted }}>Streak Freeze{streakFreezes === 1 ? "" : "s"}</div>
          </div>
        </div>
        <div style={{ fontSize: 11, color: T.textMuted, marginBottom: 22, lineHeight: 1.5 }}>
          Miss a single day and a Streak Freeze automatically covers it — your streak keeps going. Earn more Streak Freezes as you pass milestones below.
        </div>

        <div style={{ position: "relative", overflowX: "auto", paddingBottom: 8 }}>
          <div style={{ display: "flex", alignItems: "flex-start", gap: 22, position: "relative", padding: "30px 10px 6px", minWidth: STREAK_REWARDS.length * 92 }}>
            <div style={{ position: "absolute", left: 10, right: 10, top: 56, height: 4, borderRadius: 4, background: T.border, zIndex: 0 }} />
            <div style={{ position: "absolute", left: 10, top: 56, height: 4, borderRadius: 4, background: `linear-gradient(90deg, ${col.primary}, ${THEMES.sage.gold})`, zIndex: 1, width: `${trackProgressPct}%`, maxWidth: "calc(100% - 20px)", transition: "width 0.5s" }} />
            {STREAK_REWARDS.map(r => {
              const claimed = streak >= r.days;
              return (
                <div key={r.days} style={{ position: "relative", zIndex: 2, display: "flex", flexDirection: "column", alignItems: "center", width: 80, flexShrink: 0 }}>
                  <div style={{
                    width: 52, height: 52, borderRadius: "50%", display: "flex", alignItems: "center", justifyContent: "center",
                    background: claimed ? `linear-gradient(135deg, ${col.primary}, ${col.primary}aa)` : (isDark ? "#ffffff14" : "#fff"),
                    border: claimed ? "none" : `2px solid ${T.border}`,
                    boxShadow: claimed ? "var(--sh-md)" : "none", color: claimed ? "#fff" : T.textMuted,
                    fontWeight: 800, fontSize: 14, transition: "all 0.3s",
                  }}>
                    {r.freeze > 0
                      ? <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M12 2v20M4.5 6.5l15 11M19.5 6.5l-15 11M2 12h20" /></svg>
                      : <span>{r.days}</span>}
                  </div>
                  <div style={{ fontSize: 10, fontWeight: 700, color: T.text, marginTop: 6, textAlign: "center" }}>{r.days} days</div>
                  <div style={{ fontSize: 9, color: T.textMuted, textAlign: "center", lineHeight: 1.3 }}>{r.label}</div>
                  <div style={{ fontSize: 9, color: col.primary, fontWeight: 700, marginTop: 1, textAlign: "center" }}>+{r.xp} XP{r.freeze ? ` · +${r.freeze} freeze` : ""}</div>
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}

function ToastStack({ notifications, isDark, col }) {
  const current = notifications[0] || null;
  const { rendered, closing } = useExitAnimation(!!current, 220);
  // Keep the last toast's text around while it plays its exit animation, since `current`
  // goes null (or swaps to the next one) the instant it's removed from the array.
  const [lastToast, setLastToast] = useState(current);
  useEffect(() => { if (current) setLastToast(current); }, [current]);
  const toast = current || lastToast;
  if (!rendered || !toast) return null;
  return (
    <div style={{ position: "fixed", bottom: 100, right: 24, zIndex: 300, display: "flex", flexDirection: "column-reverse", gap: 8, maxWidth: 320, pointerEvents: "none" }}>
      <div key={toast.id} style={{ background: isDark ? "#1e293b" : "#1e293b", color: "#fff", padding: "10px 16px", borderRadius: 10, fontSize: 13, fontWeight: 500, boxShadow: "0 4px 20px rgba(0,0,0,0.25)", animation: `${closing ? "slideOut" : "slideIn"} 0.25s ease both`, borderLeft: `3px solid ${col.primary}` }}>
        {toast.msg}
      </div>
    </div>
  );
}

function FeedbackPanel({ col, isDark, T, addNotification }) {
  const [text, setText] = useState("");
  return (
    <div>
      <textarea value={text} onChange={e => setText(e.target.value)} placeholder="Ideas, bugs, or praise..." style={{ width: "100%", height: 80, padding: 10, borderRadius: 10, border: `1px solid ${T.border}`, fontSize: 13, resize: "none", background: T.inputBg, color: T.inputColor }} />
      <button onClick={() => { if (text.trim()) { addNotification("Feedback sent — thank you!"); setText(""); } }} disabled={!text.trim()} style={{ marginTop: 8, padding: "8px 16px", background: text.trim() ? col.primary : T.border, color: "#fff", border: "none", borderRadius: 10, cursor: text.trim() ? "pointer" : "default", fontSize: 13, fontWeight: 600 }}>Send</button>
    </div>
  );
}

// ── Empty state (icon + message instead of plain gray text) ──
// Soft gray line-art instead of an icon in a colored circle — reads as "workspace",
// not "app chrome."
// A single keyboard key rendered as a small pill, used in the study-mode shortcut hints.
function KbdHint({ T, children }) {
  return (
    <kbd style={{ display: "inline-block", minWidth: 15, padding: "1px 5px", borderRadius: 5, background: T.surface2, border: `1px solid ${T.border}`, fontSize: 10.5, fontWeight: 700, fontFamily: "inherit", color: T.textMuted, lineHeight: 1.5, verticalAlign: "middle" }}>{children}</kbd>
  );
}

// A "Quick controls" pill that opens a small popover of a study mode's shortcuts/how-to.
// Keeps the hints one click away at the top of the mode instead of parked at the bottom of
// the screen. Each item is { label, keys? } — keys render as pressable-looking pills.
function QuickControls({ T, items, title = "Keyboard shortcuts" }) {
  const mobile = useContext(MobileModeContext);
  const [open, setOpen] = useState(false);
  const { rendered, closing } = useExitAnimation(open, 150);
  const ref = useRef();
  useEffect(() => {
    const h = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    document.addEventListener("mousedown", h);
    return () => document.removeEventListener("mousedown", h);
  }, []);
  // These pills are mostly keyboard shortcuts — meaningless on touch, and they crowd the
  // mode toolbar on a phone. Drop them entirely on mobile. (After all hooks, per rules of hooks.)
  if (mobile) return null;
  return (
    <div ref={ref} style={{ position: "relative", flexShrink: 0 }}>
      <button onClick={() => setOpen(o => !o)} title="Show controls" style={{ display: "inline-flex", alignItems: "center", gap: 6, padding: "5px 12px", borderRadius: 20, border: `1px solid ${T.border}`, background: open ? T.surface2 : "transparent", color: T.textMuted, cursor: "pointer", fontSize: 12, fontWeight: 700 }}>
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="2" y="6" width="20" height="12" rx="2" /><path d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M7 14h10" /></svg>
        Quick controls
      </button>
      {rendered && (
        <div style={{ position: "absolute", top: "calc(100% + 6px)", left: 0, zIndex: 60, width: 224, background: T.surface, border: `1px solid ${T.border}`, borderRadius: 12, boxShadow: "var(--sh-lg)", padding: "10px 12px", transformOrigin: "top left", animation: `${closing ? "dropOut" : "dropIn"} 0.15s ease both` }}>
          <div style={{ fontSize: 10.5, fontWeight: 800, letterSpacing: "0.06em", textTransform: "uppercase", color: T.textMuted, marginBottom: 6 }}>{title}</div>
          {items.map((it, i) => (
            <div key={i} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, padding: "5px 0" }}>
              <span style={{ fontSize: 12.5, color: T.text, lineHeight: 1.4 }}>{it.label}</span>
              {it.keys && <span style={{ display: "inline-flex", gap: 3, flexShrink: 0 }}>{it.keys.map((k, j) => <KbdHint key={j} T={T}>{k}</KbdHint>)}</span>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function EmptyState({ T, col, title, hint }) {
  const minimal = useContext(MinimalModeContext);
  // Notion's empty states skip illustration entirely — just quiet text.
  if (minimal) {
    return (
      <div style={{ textAlign: "center", padding: "28px 24px", color: T.textMuted }}>
        <div style={{ fontSize: 13, color: T.textMuted }}>{title}</div>
        {hint && <div style={{ fontSize: 12, marginTop: 3, color: "#9B9A97" }}>{hint}</div>}
      </div>
    );
  }
  return (
    <div style={{ textAlign: "center", padding: "48px 24px", color: T.textMuted }}>
      <svg width="72" height="60" viewBox="0 0 72 60" fill="none" style={{ margin: "0 auto 16px" }}>
        <rect x="14" y="10" width="34" height="44" rx="6" transform="rotate(-8 14 10)" stroke={T.border} strokeWidth="1.6" />
        <rect x="20" y="7" width="34" height="44" rx="6" transform="rotate(4 20 7)" stroke={T.border} strokeWidth="1.6" />
        <rect x="17" y="9" width="34" height="44" rx="6" fill={T.surface} stroke={T.textMuted} strokeWidth="1.6" />
        <path d="M27 24h14M27 31h14M27 38h8" stroke={T.textMuted} strokeWidth="1.6" strokeLinecap="round" opacity="0.6" />
      </svg>
      <div style={{ fontSize: 14, fontWeight: 700, color: T.text }}>{title}</div>
      {hint && <div style={{ fontSize: 12, marginTop: 4 }}>{hint}</div>}
    </div>
  );
}

// ── Distinct SVG glyph per badge (replaces single-letter icons) ──
function BadgeIcon({ id, color = "currentColor", size = 22 }) {
  const p = { width: size, height: size, viewBox: "0 0 24 24", fill: "none", stroke: color, strokeWidth: 1.9, strokeLinecap: "round", strokeLinejoin: "round" };
  const glyphs = {
    b1: <svg {...p}><rect x="3" y="5" width="18" height="13" rx="2"/><path d="M3 9h18"/></svg>,
    b2: <svg {...p}><path d="M12 3v4M12 17v4M3 12h4M17 12h4M5.6 5.6l2.8 2.8M15.6 15.6l2.8 2.8M5.6 18.4l2.8-2.8M15.6 8.4l2.8-2.8"/></svg>,
    b3: <svg {...p}><path d="M5 4h14v4a5 5 0 0 1-5 5h-4a5 5 0 0 1-5-5z"/><path d="M9 13v4M15 13v4M8 21h8"/></svg>,
    b4: <svg {...p}><path d="M20 14a8 8 0 1 1-9.5-9 6 6 0 0 0 9.5 9z"/></svg>,
    b5: <svg {...p}><rect x="3" y="4" width="7" height="7" rx="1.5"/><rect x="14" y="4" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="6" rx="1.5"/><rect x="14" y="14" width="7" height="6" rx="1.5"/></svg>,
    b6: <svg {...p}><path d="M13 3 4 14h7l-1 7 9-11h-7z"/></svg>,
    b7: <svg {...p}><path d="M3 17l3-9 3 5 3-8 3 8 3-5 3 9z"/><path d="M4 20h16"/></svg>,
    b8: <svg {...p}><path d="M12 16V5M8 9l4-4 4 4"/><path d="M5 19h14"/></svg>,
    b9: <svg {...p}><circle cx="12" cy="9" r="5"/><path d="M9 9h6M12 6v6"/><path d="M5 21c1.5-3 4-4.5 7-4.5S17.5 18 19 21"/></svg>,
    b10:<svg {...p}><rect x="3" y="7" width="18" height="13" rx="3"/><circle cx="12" cy="13" r="3.5"/><path d="M8 7l1.5-3h5L16 7"/></svg>,
    b11:<svg {...p}><rect x="3" y="4" width="18" height="17" rx="2.5"/><path d="M3 9h18M8 2v4M16 2v4"/><path d="M9 14l2 2 4-4"/></svg>,
    b12:<svg {...p}><path d="M12 5.5c2 3 5 4 5 8a5 5 0 0 1-10 0c0-1.5.6-2.5 1.4-3.3C8.6 10.5 9 12.5 12 12.5c0-2-1-4 0-7z"/></svg>,
    b13:<svg {...p}><path d="M3 8l4 3 5-7 5 7 4-3-2 12H5z"/><path d="M5 20h14"/></svg>,
    b14:<svg {...p}><path d="M12 2c1.5 3 4.5 4 4.5 8a4.5 4.5 0 0 1-9 0c0-2 1-3 2-4 .5 2 1 3 2.5 3 0-2-1-4 0-7z"/><path d="M12 22v-3"/></svg>,
    b15:<svg {...p}><path d="M4 20V7l8-4 8 4v13"/><path d="M9 20v-6h6v6"/><path d="M12 3v4"/></svg>,
    b16:<svg {...p}><path d="M5 3h11l3 3v15H5z"/><path d="M9 9h7M9 13h7M9 17h4"/></svg>,
    b17:<svg {...p}><path d="M18 5.5h3v3M3 8.5c5 0 7 10 12 10h3M18 15.5h3v3M3 18.5c4 0 6-3 8-6"/></svg>,
    b18:<svg {...p}><circle cx="12" cy="13" r="8"/><path d="M12 13V9M12 13l3 2M9 2h6"/></svg>,
    b19:<svg {...p}><circle cx="12" cy="9" r="4"/><path d="M5 20c1.5-3.5 4-5 7-5s5.5 1.5 7 5"/></svg>,
    b20:<svg {...p}><path d="M4 7h16l-1.5 12h-13z"/><path d="M9 7V5h6v2M9 11v4M15 11v4"/></svg>,
    b21:<svg {...p}><circle cx="12" cy="12" r="9"/><path d="M8 12l3 3 5-6"/></svg>,
    b22:<svg {...p}><path d="M5 4h14v4a5 5 0 0 1-5 5h-4a5 5 0 0 1-5-5z"/><path d="M9 13v4M15 13v4M8 21h8"/></svg>,
    b23:<svg {...p}><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18"/></svg>,
    b24:<svg {...p}><path d="M5 4h12a2 2 0 0 1 2 2v14H7a2 2 0 0 1-2-2z"/><path d="M9 4v16"/></svg>,
    b25:<svg {...p}><path d="M12 3l8 4-8 4-8-4z"/><path d="M4 11l8 4 8-4M4 15l8 4 8-4"/></svg>,
    b26:<svg {...p}><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 3"/></svg>,
    b27:<svg {...p}><path d="M12 3l2.5 5.5L20 9l-4 4 1 6-5-3-5 3 1-6-4-4 5.5-.5z"/></svg>,
    b28:<svg {...p}><path d="M4 18l5-5 3 3 8-8"/><path d="M16 8h4v4"/></svg>,
    mystery:<svg {...p}><circle cx="12" cy="12" r="9"/><path d="M9.5 9.5a2.5 2.5 0 0 1 4.5 1.5c0 1.6-2 2-2 3.2"/><path d="M12 17.5h.01"/></svg>,
  };
  return glyphs[id] || <svg {...p}><circle cx="12" cy="12" r="8"/></svg>;
}

// ── Profile characters (selectable avatars) — bold ink line-art on a colored ring ──
const AVATARS = [
  { id: "bob",      color: "#60a5fa" },
  { id: "smiley",   color: "#f59e0b" },
  { id: "curly",    color: "#ef4444" },
  { id: "freckles", color: "#ec4899" },
  { id: "cap",      color: "#22c55e" },
  { id: "bun",      color: "#8b5cf6" },
  { id: "bot",      color: "#0ea5e9" },
  { id: "specs",    color: "#14b8a6" },
];
function AvatarGlyph({ id, size = 22, color = "#15212e" }) {
  const p = { width: size, height: size, viewBox: "0 0 48 48", fill: "none", stroke: color, strokeWidth: 2.3, strokeLinecap: "round", strokeLinejoin: "round" };
  const dot = (cx, cy, r = 2.1) => <circle cx={cx} cy={cy} r={r} fill={color} stroke="none" />;
  const g = {
    bob: <svg {...p}>
      <path d="M10 24C10 9 38 9 38 24c-1-4-3-6-5-7-2 2-4 3-9 3s-7-1-9-3c-2 1-4 3-5 7z" fill={color} stroke="none"/>
      <path d="M10 23q-2 9 3 14M38 23q2 9-3 14"/>
      <path d="M15 23l5 1M33 23l-5 1"/>
      {dot(19, 27)}{dot(29, 27)}
      <path d="M20 33q4 3 8 0"/>
    </svg>,
    smiley: <svg {...p}>
      <path d="M22 12q2-5 4 0"/>
      {dot(18, 24)}{dot(30, 24)}
      <path d="M14 24q1-3 4-1M30 23q3-2 4 1"/>
      <path d="M16 30q8 9 16 0"/>
    </svg>,
    curly: <svg {...p}>
      <circle cx="13" cy="15" r="4.5"/><circle cx="20" cy="11" r="4.5"/><circle cx="28" cy="11" r="4.5"/><circle cx="35" cy="15" r="4.5"/>
      {dot(19, 27)}{dot(29, 27)}
      <path d="M18 32q6 5 12 0"/>
    </svg>,
    freckles: <svg {...p}>
      <path d="M21 13q3-5 6 0"/>
      {dot(18, 23)}{dot(30, 23)}
      {dot(13, 28, 0.9)}{dot(16, 30, 0.9)}{dot(13, 31, 0.9)}
      {dot(35, 28, 0.9)}{dot(32, 30, 0.9)}{dot(35, 31, 0.9)}
      <path d="M16 30q8 10 16 0"/>
    </svg>,
    cap: <svg {...p}>
      <path d="M9 20C12 8 36 8 39 20Z" fill={color} stroke="none"/>
      <path d="M37 20l8 2q-4 3-8 1z" fill={color} stroke="none"/>
      {dot(18, 28)}{dot(30, 28)}
      <path d="M19 33q5 3 10 0"/>
    </svg>,
    bun: <svg {...p}>
      <circle cx="24" cy="9" r="5"/>
      <path d="M13 21q11-9 22 0"/>
      <path d="M13 21q-2 9 2 14M35 21q2 9-2 14"/>
      {dot(19, 27)}{dot(29, 27)}
      <path d="M20 32q4 3 8 0"/>
    </svg>,
    bot: <svg {...p}>
      <rect x="11" y="15" width="26" height="23" rx="6"/>
      <path d="M24 15V9"/>{dot(24, 7, 2)}
      <path d="M11 24H8M37 24h3"/>
      {dot(18, 26, 2.4)}{dot(30, 26, 2.4)}
      <path d="M18 33h12"/>
    </svg>,
    specs: <svg {...p}>
      <path d="M10 17C15 8 33 8 38 16q-9-5-22-1z" fill={color} stroke="none"/>
      <circle cx="18" cy="27" r="5.5"/><circle cx="31" cy="27" r="5.5"/>
      <path d="M23.5 26h2M12.5 25l-3-1"/>
      {dot(18, 27, 1.6)}{dot(31, 27, 1.6)}
      <path d="M20 36q4 2 8 0"/>
    </svg>,
  };
  return g[id] || g.smiley;
}

// ── Input / Select helpers ──
function Input({ T, style = {}, ...props }) {
  return <input style={{ padding: "10px 12px", borderRadius: 10, border: `1px solid ${T.border}`, background: T.inputBg, color: T.inputColor, fontSize: 13, ...style }} {...props} />;
}
function Btn({ col, variant = "primary", style = {}, children, ...props }) {
  const minimal = useContext(MinimalModeContext);
  const dark = useContext(DarkModeContext);
  const styles = minimal ? {
    // Flat buttons invert on dark backgrounds so they stay visible.
    primary: { background: dark ? "#e6e6e4" : "#191919", color: dark ? "#191919" : "#fff", border: "none", boxShadow: "none" },
    secondary: { background: "transparent", color: dark ? "#e6e6e4" : "#191919", border: `1px solid ${dark ? "#ffffff2b" : "#E9E9E7"}` },
    ghost: { background: "transparent", color: dark ? "#e6e6e4" : "#191919", border: `1px solid ${dark ? "#ffffff2b" : "#E9E9E7"}` },
  } : {
    primary: { background: col.primary, color: "#fff", border: "none", boxShadow: "var(--sh-sm)" },
    secondary: { background: "transparent", color: col.primary, border: `1px solid ${col.primary}` },
    ghost: { background: "transparent", color: "inherit", border: "1px solid #e2e8f033" },
  };
  return <button style={{ minHeight: variant === "primary" ? (minimal ? 38 : 48) : (minimal ? 34 : 44), padding: minimal ? "8px 16px" : "12px 20px", borderRadius: minimal ? 6 : 10, cursor: "pointer", fontSize: minimal ? 13 : 15, fontWeight: minimal ? 500 : 600, ...styles[variant], ...style }} {...props}>{children}</button>;
}

// A dropdown you can type into to filter a long list of options, instead of scrolling one giant <select>.
function SearchableSelect({ col, isDark, T, value, onChange, options, placeholder = "Search..." }) {
  const [open, setOpen] = useState(false);
  const { rendered, closing } = useExitAnimation(open, 150);
  const [query, setQuery] = useState("");
  const ref = useRef(null);

  useEffect(() => {
    const onDocClick = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    document.addEventListener("mousedown", onDocClick);
    return () => document.removeEventListener("mousedown", onDocClick);
  }, []);

  const q = query.trim().toLowerCase();
  const filtered = q ? options.filter(o => o.toLowerCase().includes(q)) : options;

  return (
    <div ref={ref} style={{ position: "relative" }}>
      <button type="button" onClick={() => setOpen(o => !o)} style={{
        width: "100%", textAlign: "left", padding: "10px 12px", borderRadius: 10,
        border: `1px solid ${T.border}`, background: T.inputBg, color: value ? T.inputColor : T.textMuted,
        cursor: "pointer", fontSize: 13, display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8,
      }}>
        <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{value || placeholder}</span>
        <span style={{ color: T.textMuted, flexShrink: 0 }}>▾</span>
      </button>
      {rendered && (
        <div style={{
          position: "absolute", top: "calc(100% + 4px)", left: 0, right: 0, zIndex: 60,
          background: T.surface, border: `1px solid ${T.border}`, borderRadius: 12, boxShadow: "var(--sh-lg)",
          maxHeight: 260, display: "flex", flexDirection: "column", overflow: "hidden",
          transformOrigin: "top", animation: `${closing ? "dropOut" : "dropIn"} 0.15s ease both`,
        }}>
          <input autoFocus value={query} onChange={e => setQuery(e.target.value)} placeholder="Search subjects..." style={{
            padding: "10px 12px", border: "none", borderBottom: `1px solid ${T.border}`, outline: "none",
            fontSize: 13, background: T.inputBg, color: T.inputColor,
          }} />
          <div style={{ overflowY: "auto" }}>
            {filtered.length ? filtered.map(o => (
              <button key={o} type="button" onClick={() => { onChange(o); setOpen(false); setQuery(""); }} style={{
                display: "block", width: "100%", textAlign: "left", padding: "9px 12px", border: "none", cursor: "pointer",
                fontSize: 13, color: T.text, background: o === value ? (isDark ? col.primary + "22" : col.light) : "none",
              }}>{o}</button>
            )) : <div style={{ padding: 12, fontSize: 12, color: T.textMuted }}>No matches</div>}
          </div>
        </div>
      )}
    </div>
  );
}

// ============================================================
// HOME PAGE
// ============================================================
function HomePage({ sets, testEvents, streak, col, isDark, T, navigate, tr, onQuick5, onReviewDue, onNewSet, onViewEvent }) {
  const minimal = useContext(MinimalModeContext);
  const mobile = useContext(MobileModeContext);
  // Cards that have been studied before (have a dueDate) and are now due again — the genuine
  // spaced-repetition backlog. Excludes never-touched cards, which isCardDue() also flags.
  const dueForReview = sets.reduce((n, s) => n + s.cards.filter(c => c.dueDate && isCardDue(c)).length, 0);
  // Best-effort "in progress" signal — a set with at least one card that's been touched
  // but not yet mastered. No per-set "last studied" timestamp exists to do this precisely.
  const inProgress = sets.find(s => s.cards.some(c => (c.confidence || 0) > 0 && (c.confidence || 0) < 2));
  const daysUntil = (dateStr) => {
    const d = new Date(dateStr); d.setHours(0, 0, 0, 0);
    const now = new Date(); now.setHours(0, 0, 0, 0);
    return Math.round((d - now) / 86400000);
  };
  const future = testEvents
    .map(e => ({ ...e, days: daysUntil(e.date) }))
    .filter(e => e.days >= 0)
    .sort((a, b) => a.days - b.days);
  const nearest = future[0] || null;
  const whenText = (d) => d === 0 ? "Today" : d === 1 ? "Tomorrow" : `In ${d} days`;

  const activities = [
    { label: "Study Flashcards", minimalLabel: "Flashcards",   id: "library",  accent: "#60a5fa", tabler: "flashcards" },
    { label: "Tutor",    minimalLabel: "Tutor",        id: "tutor",    accent: "#c084fc", tabler: "tutor" },
    { label: "Calendar",         minimalLabel: "Calendar",     id: "calendar", accent: "#f97316", tabler: "calendar" },
    { label: "Resource Bin",     minimalLabel: "Resource bin", id: "bin",      accent: "#34d399", tabler: "bin" },
  ];

  return (
    <div style={{ padding: 24, maxWidth: minimal ? 1100 : 820, margin: "0 auto" }}>
      {/* Hero */}
      {minimal ? (
        <div style={{ border: `1px solid ${T.border}`, borderRadius: 8, padding: "16px 20px", display: "flex", justifyContent: "space-between", alignItems: "center", gap: 16, marginBottom: 16 }}>
          <div>
            <div style={{ fontSize: 12, color: T.textMuted, marginBottom: 4 }}>{inProgress ? "Continue where you left off" : "Nothing in progress"}</div>
            <div className="display-face" style={{ fontSize: 17, fontWeight: 500, color: T.text }}>
              {inProgress ? inProgress.title : "Ready to study?"}
            </div>
            <div style={{ fontSize: 13, color: T.textMuted, marginTop: 2 }}>
              {inProgress ? `${inProgress.cards.filter(c => (c.confidence || 0) > 0).length} of ${inProgress.cards.length} cards reviewed` : "A 5-question burst on what you're still learning."}
            </div>
          </div>
          {inProgress ? (
            <Btn col={col} onClick={() => navigate("library")} style={{ flexShrink: 0 }}>Resume</Btn>
          ) : (
            <Btn col={col} onClick={onQuick5} style={{ flexShrink: 0 }}>Start Quick 5</Btn>
          )}
        </div>
      ) : (
      <div style={{ background: `linear-gradient(135deg, ${col.primary}, ${col.primary}aa)`, borderRadius: mobile ? 16 : 20, padding: mobile ? "18px 20px" : "28px 28px", color: "#fff", marginBottom: mobile ? 20 : 32, display: "flex", justifyContent: "space-between", alignItems: "center", gap: 16, boxShadow: "var(--sh-md)" }}>
        <div style={{ fontSize: mobile ? 20 : 26, fontWeight: 800 }}>{tr("Welcome back!")}</div>
        {/* Streak card is redundant on phones — it also lives in the streak modal and on
            Progress — so drop it here to reclaim width and stop the header from overflowing. */}
        {!mobile && (
        <div data-tour="streak" style={{ flexShrink: 0, background: "rgba(255,255,255,0.15)", border: "1px solid rgba(255,255,255,0.4)", borderRadius: 18, padding: "14px 22px", display: "flex", flexDirection: "column", alignItems: "center", gap: 4, minWidth: 92 }}>
          <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
            <path d="M12 2c1.2 3.5 4.6 4.9 4.6 8.6a4.6 4.6 0 1 1-9.2 0c0-2 .9-3.4 2.1-4.5.5 2.2 1.3 3.2 2.9 3.4C13 7 11.5 5 12 2z" />
          </svg>
          <div style={{ fontSize: 13, fontWeight: 700, opacity: 0.95 }}><span className="stat-num">{streak}</span> {tr("day streak")}</div>
        </div>
        )}
      </div>
      )}

      {/* Spaced-repetition nudge — only shows when real scheduled reviews have come due. */}
      {dueForReview > 0 && (
        <button onClick={onReviewDue} className="lift" style={{ width: "100%", display: "flex", alignItems: "center", gap: 14, textAlign: "left", cursor: "pointer", background: isDark ? "#d9770618" : "#fffbeb", border: `1px solid ${isDark ? "#d9770655" : "#fde68a"}`, borderRadius: minimal ? 8 : 16, padding: minimal ? "12px 16px" : "16px 20px", marginBottom: minimal ? 16 : 24 }}>
          <div style={{ flexShrink: 0, width: minimal ? 34 : 42, height: minimal ? 34 : 42, borderRadius: "50%", background: isDark ? "#d9770633" : "#fef3c7", display: "flex", alignItems: "center", justifyContent: "center" }}>
            <svg width={minimal ? 17 : 20} height={minimal ? 17 : 20} viewBox="0 0 24 24" fill="none" stroke="#d97706" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round"><path d="M3 12a9 9 0 1 0 9-9 9 9 0 0 0-6.4 2.6L3 8" /><path d="M3 4v4h4" /><path d="M12 8v4l3 2" /></svg>
          </div>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontWeight: 700, fontSize: minimal ? 14 : 15, color: T.text }}>{dueForReview} card{dueForReview === 1 ? "" : "s"} due for review</div>
            <div style={{ fontSize: minimal ? 12 : 13, color: T.textMuted, marginTop: 1 }}>Spaced repetition keeps these from slipping — a quick pass now locks them in.</div>
          </div>
          <span style={{ flexShrink: 0, fontWeight: 700, fontSize: 13, color: "#fff", background: "#d97706", padding: "8px 16px", borderRadius: 20 }}>Review now</span>
        </button>
      )}

      {/* Activities */}
      <div style={{ marginBottom: minimal ? 20 : 24 }}>
        {!minimal && <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 12, color: T.text }}>{tr("Activities")}</div>}
        <div data-tour="activities" style={{ display: "grid", gridTemplateColumns: minimal ? "repeat(4, minmax(0, 1fr))" : (mobile ? "repeat(4, minmax(0, 1fr))" : "repeat(auto-fill, minmax(140px, 1fr))"), gap: minimal ? 10 : (mobile ? 8 : 16) }}>
          {activities.map((a, i) => (
            <button key={a.id} onClick={() => navigate(a.id)} className={minimal ? "" : "card lift rise"} style={minimal ? {
              padding: 12, background: "transparent", borderRadius: 8, border: `1px solid ${T.border}`, cursor: "pointer",
              textAlign: "left",
            } : {
              padding: mobile ? "12px 6px" : "20px 12px", background: T.surface, borderRadius: mobile ? 12 : 16,
              textAlign: "center", animationDelay: `${i * 45}ms`,
            }}>
              {minimal ? (
                <>
                  <TablerIcon id={a.tabler} size={18} color={T.textMuted} />
                  <div style={{ fontSize: 13, color: T.text, marginTop: 8 }}>{a.minimalLabel}</div>
                </>
              ) : (
                <>
                  <div style={{ width: mobile ? 34 : 44, height: mobile ? 34 : 44, borderRadius: mobile ? 10 : 13, margin: mobile ? "0 auto 7px" : "0 auto 10px", display: "flex", alignItems: "center", justifyContent: "center", background: a.accent + "1f" }}>
                    <NavIcon id={a.id} col={{ primary: a.accent }} active />
                  </div>
                  <div style={{ fontSize: mobile ? 11 : 13, fontWeight: 600, color: T.text, lineHeight: 1.2 }}>{mobile ? a.minimalLabel : a.label}</div>
                </>
              )}
            </button>
          ))}
        </div>
      </div>

      {/* Quick 5 — one-tap adaptive burst (skip the standalone banner in Minimal mode when
          it's already the compact header's primary action, so it isn't offered twice) */}
      {!(minimal && !inProgress) && (
      <button onClick={onQuick5} className="lift" style={minimal ? {
        width: "100%", textAlign: "left", cursor: "pointer", border: `1px solid ${T.border}`, borderRadius: 8, padding: "16px 20px",
        color: T.text, background: T.surface, display: "flex", alignItems: "center", gap: 14, marginBottom: 32,
      } : {
        width: "100%", textAlign: "left", cursor: "pointer", border: "none", borderRadius: 18, padding: "18px 22px",
        color: "#fff", background: `linear-gradient(135deg, ${col.primary}, ${col.primary}cc)`, boxShadow: "var(--sh-md)",
        display: "flex", alignItems: "center", gap: 14, marginBottom: 32,
      }}>
        <div style={{ width: 48, height: 48, borderRadius: minimal ? 8 : 14, background: minimal ? T.surface2 : "rgba(255,255,255,0.2)", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
          <svg width="26" height="26" fill="none" stroke={minimal ? T.text : "#fff"} strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M13 2L4 14h7l-1 8 9-12h-7z" /></svg>
        </div>
        <div style={{ flex: 1 }}>
          <div style={{ fontSize: 18, fontWeight: 800 }}>Quick 5</div>
          <div style={{ fontSize: 12.5, opacity: minimal ? 1 : 0.9, color: minimal ? T.textMuted : undefined }}>A 5-question burst on what you're still learning</div>
        </div>
        <svg width="20" height="20" fill="none" stroke={minimal ? T.textMuted : "#fff"} strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" style={{ opacity: 0.9, flexShrink: 0 }}><path d="M7 4l6 6-6 6" /></svg>
      </button>
      )}

      {/* Next test reminder — or your study sets if no test is coming up */}
      <div style={{ marginBottom: 8 }}>
        {nearest ? (
          <div className={minimal ? "rise" : "card rise"} style={minimal ? {
            border: `1px solid ${T.border}`, borderRadius: 8, padding: 16, display: "flex", alignItems: "center", gap: 16,
          } : { background: T.surface, borderRadius: 18, padding: 18, borderLeft: `5px solid ${nearest.color || col.primary}`, display: "flex", alignItems: "center", gap: 16, boxShadow: "var(--sh-md)" }}>
            <div style={{ width: 56, height: 56, borderRadius: minimal ? 8 : 15, flexShrink: 0, background: minimal ? T.surface2 : (nearest.color || col.primary) + "1f", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center" }}>
              {nearest.days === 0 ? (
                <div style={{ fontSize: 13, fontWeight: 800, color: "#ef4444" }}>Today</div>
              ) : (<>
                <div className={minimal ? "display-face" : ""} style={{ fontSize: 22, fontWeight: 800, lineHeight: 1, color: nearest.days <= 1 ? "#ef4444" : nearest.days <= 3 ? "#f97316" : (minimal ? T.text : col.primary) }}>{nearest.days}</div>
                <div style={{ fontSize: 9, fontWeight: 700, color: T.textMuted, letterSpacing: "0.05em" }}>{nearest.days === 1 ? "DAY" : "DAYS"}</div>
              </>)}
            </div>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 11, color: T.textMuted, fontWeight: minimal ? 600 : 700, textTransform: minimal ? "none" : "uppercase", letterSpacing: minimal ? "normal" : "0.06em" }}>Next test</div>
              <div style={{ fontSize: 17, fontWeight: 800, color: T.text }}>{nearest.title}</div>
              <div style={{ fontSize: 12, color: T.textMuted, marginTop: 2 }}>{whenText(nearest.days)} · {nearest.date}{nearest.days <= 1 ? " — time to study" : ""}</div>
            </div>
            <Btn col={col} onClick={() => onViewEvent ? onViewEvent(nearest.date) : navigate("calendar")} style={{ flexShrink: 0 }}>View</Btn>
          </div>
        ) : (
          <>
            <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 12, display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <span style={{ color: T.text }}>{tr("Your Study Sets")}</span>
              <button onClick={() => navigate("library")} style={{ background: "none", border: "none", color: col.primary, cursor: "pointer", fontSize: 12, fontWeight: 600 }}>{tr("View all")}</button>
            </div>
            {sets.length > 0 ? (
              minimal ? (
                <div style={{ border: `1px solid ${T.border}`, borderRadius: 8, overflow: "hidden" }}>
                  {sets.slice(0, 5).map((s, i) => {
                    const mastPct = s.cards.length ? Math.round((s.cards.filter(c => (c.confidence || 0) >= 2).length / s.cards.length) * 100) : 0;
                    return (
                    <div key={s.id} onClick={() => navigate("library")} style={{
                      display: "flex", alignItems: "center", height: 40, padding: "0 14px", cursor: "pointer",
                      borderTop: i > 0 ? `1px solid ${T.border}` : "none",
                    }}
                      onMouseEnter={e => e.currentTarget.style.background = T.surface2}
                      onMouseLeave={e => e.currentTarget.style.background = "transparent"}
                    >
                      <span style={{ fontSize: 14, marginRight: 10, flexShrink: 0 }}>{SUBJECT_EMOJI[s.subject] || "📄"}</span>
                      <span style={{ fontSize: 13, color: T.text, flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{s.title}</span>
                      <span style={{ fontSize: 12, color: T.textMuted, width: 70, flexShrink: 0 }}>{s.cards.length} cards</span>
                      <span style={{ fontSize: 12, color: T.textMuted, width: 40, flexShrink: 0 }}>{mastPct}%</span>
                    </div>
                    );
                  })}
                </div>
              ) : (
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(200px, 1fr))", gap: 16 }}>
                {sets.slice(0, 3).map((s, i) => (
                  <div key={s.id} className="card lift rise" onClick={() => navigate("library")} style={{ background: T.surface, borderRadius: 16, padding: 16, animationDelay: `${i * 45}ms` }}>
                    <div style={{ width: 32, height: 5, background: s.color, borderRadius: 3, marginBottom: 10 }} />
                    <div style={{ fontWeight: 600, fontSize: 13, color: T.text }}>{s.title}</div>
                    <div style={{ fontSize: 11, color: T.textMuted, marginTop: 2 }}>{s.cards.length} cards</div>
                  </div>
                ))}
              </div>
              )
            ) : minimal ? (
              <div style={{ fontSize: 13, color: T.textMuted, padding: "4px 0" }}>
                No sets yet. <button onClick={onNewSet} style={{ background: "none", border: "none", color: col.primary, cursor: "pointer", fontSize: 13, fontWeight: 600, padding: 0 }}>+ New set</button>
              </div>
            ) : (
              <div className="card" style={{ background: T.surface, borderRadius: 16, padding: 20, fontSize: 13, color: T.textMuted, textAlign: "center" }}>
                No study sets yet — add some from Explore or the Resource Bin.
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}

// ============================================================
// LIBRARY PAGE
// ============================================================
const FOLDER_COLORS = ["#60a5fa", "#4ade80", "#f97316", "#c084fc", "#fb7185", "#34d399", "#94a3b8"];
// Lets the Library search box double as a color filter — typing "green" surfaces every
// folder you've colored green, not just ones whose name/subject literally says "green".
const FOLDER_COLOR_NAMES = { "#60a5fa": "blue", "#4ade80": "green", "#f97316": "orange", "#c084fc": "purple", "#fb7185": "pink", "#34d399": "teal", "#94a3b8": "gray" };
function LibraryPage({ sets, setSets, folders, createFolder, renameFolder, deleteFolder, folderColors, setFolderColor, openFolderRequest, clearOpenFolderRequest, col, isDark, T, navigate, setActiveSet, setStudyMode, addNotification, onNewSet, onEditSet, earnBadge, requestConfirm }) {
  const minimal = useContext(MinimalModeContext);
  const [search, setSearch] = useState("");
  const [section, setSection] = useState("flashcards");
  const [openMenu, setOpenMenu] = useState(null); // set id whose "..." menu is open
  const [menuPos, setMenuPos] = useState({ top: 0, left: 0 }); // portaled position (card view only — .rise's transform traps a fixed z-index to its own row)
  const [expandedFolder, setExpandedFolder] = useState(null);
  const [renamingFolder, setRenamingFolder] = useState(null); // folder name currently being renamed, or null
  const [folderRenameDraft, setFolderRenameDraft] = useState("");
  const startRenameFolder = (f) => { setRenamingFolder(f); setFolderRenameDraft(f); };
  const commitRenameFolder = (f) => { renameFolder(f, folderRenameDraft); setRenamingFolder(null); };
  const [addingFolder, setAddingFolder] = useState(false);
  const [newFolderName, setNewFolderName] = useState("");
  const commitNewFolder = () => { createFolder(newFolderName); setNewFolderName(""); setAddingFolder(false); };
  const [colorPickerFolder, setColorPickerFolder] = useState(null); // folder name whose color swatch row is open
  const [shareTarget, setShareTarget] = useState(null); // set currently open in the Share modal, or null
  const shareMenu = useExitAnimation(!!shareTarget, 200);
  // Drag a set onto a folder header (or the Unfiled bar) to file it there — an alternative to
  // picking a folder in the Edit form. Pointer-based (see useFolderDrag) so it works with touch too.
  const moveSetToFolder = (id, folderName) => {
    const target = sets.find(x => x.id === id);
    if (!target || (target.folder || "") === folderName) return;
    setSets(prev => prev.map(x => x.id === id ? { ...x, folder: folderName } : x));
    addNotification(folderName ? `Moved "${target.title}" to "${folderName}"` : `Removed "${target.title}" from its folder`);
    earnBadge && earnBadge("b46"); // Organizer
  };
  // Multi-select — see useMultiSelect above. A "Select" button arms a circular checkmark on
  // every set; tapping one (or dragging a box over several) toggles them, and a bulk-action
  // bar appears once at least one is checked.
  const { selectMode, setSelectMode, selectedIds: selectedSetIds, setSelectedIds: setSelectedSetIds, toggleSelected: toggleSetSelected, clearSelection: clearSetSelection, exitSelectMode: exitSetSelectMode, marqueeBox, startMarquee } = useMultiSelect("data-set-id");
  const bulkMoveSetsToFolder = (folderName) => {
    setSets(prev => prev.map(x => selectedSetIds.has(x.id) ? { ...x, folder: folderName } : x));
    addNotification(folderName ? `Moved ${selectedSetIds.size} set${selectedSetIds.size === 1 ? "" : "s"} to "${folderName}"` : `Removed ${selectedSetIds.size} set${selectedSetIds.size === 1 ? "" : "s"} from their folder`);
    earnBadge && earnBadge("b46"); // Organizer
    clearSetSelection();
  };
  const bulkDeleteSets = () => {
    const count = selectedSetIds.size;
    requestConfirm({
      title: `Delete ${count} set${count === 1 ? "" : "s"}?`,
      message: "Every card in them goes too. This can't be undone.",
      confirmLabel: "Delete",
      kind: "delete-set",
      onConfirm: () => {
        setSets(prev => prev.filter(x => !selectedSetIds.has(x.id)));
        addNotification(`Deleted ${count} set${count === 1 ? "" : "s"}`);
        clearSetSelection();
      },
    });
  };
  const [bulkMoveOpen, setBulkMoveOpen] = useState(false);
  const [bulkMovePos, setBulkMovePos] = useState({ top: 0, left: 0 });
  // Dragging a set that's part of the current selection moves the WHOLE selection, not just
  // the one grabbed — same as dragging one selected icon among several in Finder/Explorer.
  const handleSetDrop = (id, folderName) => {
    if (selectMode && selectedSetIds.has(id) && selectedSetIds.size > 1) bulkMoveSetsToFolder(folderName);
    else moveSetToFolder(id, folderName);
  };
  const { draggedId: draggedSetId, dragOverFolder, ghostPos, draggedLabel, start: startDrag, guardClick } = useFolderDrag(handleSetDrop);
  // Clears every card's confidence + spaced-repetition state back to "never studied" — the
  // manual escape hatch for a set whose mastery looks wrong (e.g. cards that got marked "known"
  // by something other than actually rating them), since there's no way to tell after the fact
  // which "Got it" marks were earned versus not, only to let the student wipe the slate clean.
  const resetSetProgress = (id) => {
    const target = sets.find(x => x.id === id);
    if (!target) return;
    setSets(prev => prev.map(x => x.id === id ? { ...x, cards: x.cards.map(c => ({ ...c, confidence: 0, box: 0, dueDate: null })) } : x));
    addNotification(`Reset progress on "${target.title}" — every card starts fresh.`);
  };
  // Encodes the whole set into the URL itself so a link works for anyone, on any device, with
  // no account or backend involved — they open it, the app reads the query param, imports a copy.
  const copyShareLink = async (set) => {
    try {
      const payload = { v: 1, title: set.title, subject: set.subject, color: set.color, cards: set.cards.map(c => ({ term: c.term, def: c.def, type: c.type, note: c.note })) };
      const encoded = btoa(unescape(encodeURIComponent(JSON.stringify(payload))));
      const url = `${window.location.origin}${window.location.pathname}?importSet=${encoded}`;
      await navigator.clipboard.writeText(url);
      addNotification("Share link copied — anyone who opens it can import a copy of this set.");
    } catch {
      addNotification("Couldn't copy the link — try again.");
    }
  };
  const setSetPublic = (set, isPublic) => {
    setSets(prev => prev.map(x => x.id === set.id ? { ...x, public: isPublic } : x));
    setShareTarget(prev => (prev && prev.id === set.id) ? { ...prev, public: isPublic } : prev);
    addNotification(isPublic ? "Set is now public — visible to others in Explore." : "Set set to private.");
    if (isPublic) earnBadge && earnBadge("b47"); // Sharer
  };
  // The Tutor can ask to open a folder directly ("open the green folder") — consume that
  // request once by expanding it and clearing any search that would otherwise hide it.
  useEffect(() => {
    if (!openFolderRequest) return;
    setExpandedFolder(openFolderRequest);
    setSearch("");
    clearOpenFolderRequest && clearOpenFolderRequest();
  }, [openFolderRequest, clearOpenFolderRequest]);
  useEffect(() => {
    const h = (e) => { if (!e.target.closest("[data-menu-root]")) { setOpenMenu(null); setBulkMoveOpen(false); } };
    document.addEventListener("mousedown", h);
    return () => document.removeEventListener("mousedown", h);
  }, []);

  const sections = [
    { id: "flashcards", label: "Flashcards", desc: "Flip through cards and rate how well you know each one." },
    { id: "test",       label: "Tests",      desc: "A multiple-choice test — questions and answers are shuffled every attempt." },
    { id: "match",      label: "Match",      desc: "Race the clock to pair every term with its definition." },
    { id: "learn",      label: "Learn",      desc: "Type each definition from memory to lock it in." },
  ];
  const active = sections.find(s => s.id === section);

  const searchLower = search.trim().toLowerCase();
  const folderColorName = (f) => FOLDER_COLOR_NAMES[folderColors[f]] || "";
  const filtered = sets.filter(s => s.title.toLowerCase().includes(searchLower) || s.subject?.toLowerCase().includes(searchLower) || (s.folder || "").toLowerCase().includes(searchLower) || folderColorName((s.folder || "").trim()).includes(searchLower));
  // Sets carry a `folder` label (set on create/edit), but folders also exist in their own
  // right via `folders` state — that's what lets an empty folder still show up, and be renamed.
  // While searching, only show folders that actually have a matching set in them, or — since
  // the search box doubles as a color filter — an empty folder whose own color matches (e.g.
  // typing "green" surfaces every folder colored green, not just ones with "green" in the name).
  const searching = !!searchLower;
  const folderNames = [...new Set([
    ...(searching ? folders.filter(f => folderColorName(f).includes(searchLower)) : folders),
    ...filtered.map(s => (s.folder || "").trim()).filter(Boolean),
  ])].sort((a, b) => a.localeCompare(b));
  const unfiled = filtered.filter(s => !(s.folder || "").trim());
  const isFolderOpen = (f) => (search.trim() ? true : expandedFolder === f);

  const startStudy = (set) => { setActiveSet(set); setStudyMode(section); navigate("study"); };

  return (
    <div style={{ padding: "32px 24px 24px", maxWidth: "max(820px, 67%)", margin: "0 auto" }}>
      <div style={{ display: "flex", gap: 10, marginBottom: 16 }}>
        <Input T={T} value={search} onChange={e => setSearch(e.target.value)} placeholder='Search sets or folders — try a color like "green"...' style={{ flex: 1 }} />
        <Btn col={col} variant={selectMode ? "primary" : "secondary"} onClick={() => selectMode ? exitSetSelectMode() : setSelectMode(true)}>{selectMode ? "Done" : "Select"}</Btn>
        {selectMode && <Btn col={col} variant="secondary" onClick={() => setSelectedSetIds(new Set(filtered.map(s => s.id)))}>Select All</Btn>}
        <Btn col={col} variant="secondary" onClick={() => setAddingFolder(true)}>+ Folder</Btn>
        <Btn col={col} onClick={onNewSet}>+ New Set</Btn>
      </div>

      {/* Bulk-action bar — appears once at least one set is checked. */}
      {selectedSetIds.size > 0 && (
        <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 14, padding: "8px 8px 8px 14px", background: isDark ? col.primary + "18" : col.light, borderRadius: 10 }}>
          <span style={{ fontSize: 13, fontWeight: 700, color: T.text }}>{selectedSetIds.size} selected</span>
          <div style={{ position: "relative", marginLeft: "auto" }}>
            <button onClick={(e) => {
              if (bulkMoveOpen) { setBulkMoveOpen(false); return; }
              const r = e.currentTarget.getBoundingClientRect();
              setBulkMovePos({ top: r.bottom + 4, left: r.right - 150 });
              setBulkMoveOpen(true);
            }} style={{ padding: "6px 12px", background: T.surface, border: `1px solid ${T.border}`, borderRadius: 8, cursor: "pointer", fontSize: 12, fontWeight: 600, color: T.text }}>Move to folder</button>
            {bulkMoveOpen && createPortal(
              <div data-menu-root style={{ position: "fixed", top: bulkMovePos.top, left: bulkMovePos.left, zIndex: 400, background: T.surface, border: `1px solid ${T.border}`, borderRadius: 10, boxShadow: "var(--sh-lg)", overflow: "hidden", minWidth: 150, maxHeight: 240, overflowY: "auto" }}>
                <button onClick={() => { setBulkMoveOpen(false); bulkMoveSetsToFolder(""); }} style={{ display: "block", width: "100%", textAlign: "left", padding: "9px 14px", background: "none", border: "none", cursor: "pointer", fontSize: 13, color: T.text }}>Unfiled</button>
                {folders.map(f => (
                  <button key={f} onClick={() => { setBulkMoveOpen(false); bulkMoveSetsToFolder(f); }} style={{ display: "block", width: "100%", textAlign: "left", padding: "9px 14px", background: "none", border: "none", cursor: "pointer", fontSize: 13, color: T.text }}>{f}</button>
                ))}
              </div>,
              document.body
            )}
          </div>
          <button onClick={bulkDeleteSets} style={{ padding: "6px 12px", background: "none", border: "none", cursor: "pointer", fontSize: 12, fontWeight: 600, color: "#ef4444" }}>Delete</button>
          <button onClick={clearSetSelection} style={{ padding: "6px 12px", background: "none", border: "none", cursor: "pointer", fontSize: 12, fontWeight: 600, color: T.textMuted }}>Cancel</button>
        </div>
      )}

      {addingFolder && (
        <div style={{ display: "flex", gap: 8, marginBottom: 16 }}>
          <Input
            T={T} autoFocus value={newFolderName} onChange={e => setNewFolderName(e.target.value)}
            placeholder="Folder name (e.g. a subject)"
            onKeyDown={e => { if (e.key === "Enter") commitNewFolder(); if (e.key === "Escape") { setAddingFolder(false); setNewFolderName(""); } }}
            style={{ flex: 1 }}
          />
          <Btn col={col} onClick={commitNewFolder}>Add</Btn>
          <Btn col={col} variant="ghost" onClick={() => { setAddingFolder(false); setNewFolderName(""); }}>Cancel</Btn>
        </div>
      )}

      {/* Study-mode sections */}
      <div data-tour="library" style={{ display: "flex", gap: 8, marginBottom: 8, flexWrap: "wrap" }}>
        {sections.map(sec => (
          <button key={sec.id} onClick={() => setSection(sec.id)} style={{
            padding: "8px 16px", borderRadius: 20, border: "none", cursor: "pointer", fontSize: 13, fontWeight: 600,
            background: section === sec.id ? col.primary : (isDark ? col.primary + "22" : T.surface2),
            color: section === sec.id ? "#fff" : T.text, transition: "all 0.15s",
          }}>{sec.label}</button>
        ))}
      </div>
      <div style={{ fontSize: 12, color: T.textMuted, marginBottom: 18 }}>{active.desc}</div>

      {minimal ? (() => {
        const row = (s, i, borderTop) => {
          const total = s.cards.length;
          const mastPct = total ? Math.round((s.cards.filter(c => c.confidence >= 2).length / total) * 100) : 0;
          const isSelected = selectedSetIds.has(s.id);
          return (
            <div key={s.id} data-menu-root data-set-id={s.id}
              onPointerDown={startDrag(s.id, (selectMode && isSelected && selectedSetIds.size > 1) ? `${selectedSetIds.size} sets` : s.title)}
              style={{
                display: "flex", alignItems: "center", height: 40, padding: "0 14px",
                borderTop: borderTop ? `1px solid ${T.border}` : "none", cursor: selectMode ? "pointer" : "grab", position: "relative",
                opacity: (draggedSetId === s.id || (draggedSetId && selectMode && selectedSetIds.has(draggedSetId) && isSelected)) ? 0.4 : 1,
                touchAction: "none", userSelect: "none", WebkitUserSelect: "none",
              }}
              // Only the "start studying" path is guarded — that's the one real click action
              // a failed drag's trailing click could wrongly trigger. Select-mode toggling has
              // nothing to guard against, and the guard was swallowing ordinary clicks whenever
              // a click's natural cursor jitter (trackpads especially) crossed the drag-arm
              // threshold, which made "click anywhere to select" feel broken.
              onClick={selectMode ? (() => toggleSetSelected(s.id)) : guardClick(() => startStudy(s))}
              onMouseEnter={e => e.currentTarget.style.background = T.surface2}
              onMouseLeave={e => e.currentTarget.style.background = "transparent"}
            >
              {selectMode && (
                <button
                  onClick={e => { e.stopPropagation(); toggleSetSelected(s.id); }}
                  title={isSelected ? "Deselect" : "Select"}
                  style={{
                    width: 20, height: 20, borderRadius: "50%", flexShrink: 0, padding: 0, marginRight: 10,
                    border: `2px solid ${isSelected ? col.primary : T.border}`, background: isSelected ? col.primary : "transparent",
                    cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center",
                  }}
                >
                  {isSelected && <svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="#fff" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round"><path d="M2.5 6.3l2.6 2.6L9.5 3.6" /></svg>}
                </button>
              )}
              <span style={{ fontSize: 14, marginRight: 10, flexShrink: 0 }}>{SUBJECT_EMOJI[s.subject] || "📄"}</span>
              <span style={{ fontSize: 13, color: T.text, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", flex: 1 }}>{s.title}</span>
              <span style={{ fontSize: 12, color: T.textMuted, width: 70, flexShrink: 0 }}>{s.cards.length} cards</span>
              <span className="stat-num" style={{ fontSize: 12, color: T.textMuted, flexShrink: 0, width: 40 }}>{mastPct}%</span>
              <button
                onClick={e => { e.stopPropagation(); setOpenMenu(m => (m === s.id ? null : s.id)); }}
                title="More actions"
                style={{ width: 24, height: 24, borderRadius: 5, background: "none", border: "none", cursor: "pointer", color: T.textMuted, display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}
              >
                <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><circle cx="8" cy="3" r="1.4" /><circle cx="8" cy="8" r="1.4" /><circle cx="8" cy="13" r="1.4" /></svg>
              </button>
              {openMenu === s.id && (
                <div onClick={e => e.stopPropagation()} style={{ position: "absolute", right: 8, top: "calc(100% + 2px)", zIndex: 20, background: "#fff", border: `1px solid ${T.border}`, borderRadius: 6, overflow: "hidden", minWidth: 110 }}>
                  <button onClick={() => { onEditSet(s.id); setOpenMenu(null); }} style={{ display: "block", width: "100%", textAlign: "left", padding: "8px 12px", background: "none", border: "none", cursor: "pointer", fontSize: 13, color: T.text }}>Edit</button>
                  <button onClick={() => { setShareTarget(s); setOpenMenu(null); }} style={{ display: "block", width: "100%", textAlign: "left", padding: "8px 12px", background: "none", border: "none", cursor: "pointer", fontSize: 13, color: T.text }}>Share</button>
                  <button onClick={() => { resetSetProgress(s.id); setOpenMenu(null); }} style={{ display: "block", width: "100%", textAlign: "left", padding: "8px 12px", background: "none", border: "none", cursor: "pointer", fontSize: 13, color: T.text }}>Reset progress</button>
                  <button onClick={() => { setOpenMenu(null); requestConfirm({ title: `Delete "${s.title}"?`, message: `All ${s.cards.length} card${s.cards.length === 1 ? "" : "s"} in it go too. This can't be undone.`, confirmLabel: "Delete", kind: "delete-set", onConfirm: () => { setSets(prev => prev.filter(x => x.id !== s.id)); addNotification("Set deleted"); } }); }} style={{ display: "block", width: "100%", textAlign: "left", padding: "8px 12px", background: "none", border: "none", cursor: "pointer", fontSize: 13, color: "#ef4444" }}>Delete</button>
                </div>
              )}
            </div>
          );
        };
        return (
          <div onPointerDown={startMarquee} style={{ display: "flex", flexDirection: "column", gap: 10, position: "relative" }}>
            {folderNames.map(f => {
              const items = filtered.filter(s => (s.folder || "").trim() === f);
              const open = isFolderOpen(f);
              const isRenaming = renamingFolder === f;
              return (
                <div key={f} style={{ border: `1px solid ${dragOverFolder === f ? col.primary : T.border}`, borderRadius: 8, overflow: "hidden" }}>
                  <div
                    data-drop-folder={f}
                    style={{ display: "flex", alignItems: "center", gap: 4, height: 40, padding: "0 8px 0 14px", background: dragOverFolder === f ? (isDark ? col.primary + "14" : col.light) : "transparent" }}
                  >
                    <button onClick={() => !isRenaming && setExpandedFolder(o => o === f ? null : f)} style={{ flex: 1, minWidth: 0, display: "flex", alignItems: "center", gap: 8, height: "100%", background: "none", border: "none", cursor: isRenaming ? "default" : "pointer", textAlign: "left" }}>
                      <TablerIcon id="bin" size={14} color={folderColors[f] || T.textMuted} />
                      {isRenaming ? (
                        <input
                          autoFocus value={folderRenameDraft} onChange={e => setFolderRenameDraft(e.target.value)}
                          onClick={e => e.stopPropagation()}
                          onKeyDown={e => { if (e.key === "Enter") commitRenameFolder(f); if (e.key === "Escape") setRenamingFolder(null); }}
                          onBlur={() => commitRenameFolder(f)}
                          style={{ flex: 1, minWidth: 0, fontSize: 13, fontWeight: 600, color: T.text, background: T.inputBg, border: `1px solid ${col.primary}`, borderRadius: 6, padding: "3px 6px", outline: "none" }}
                        />
                      ) : (
                        <span style={{ fontSize: 13, fontWeight: 600, color: T.text, flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{f}</span>
                      )}
                      {!isRenaming && <span style={{ fontSize: 12, color: T.textMuted }}>{items.length}</span>}
                      {!isRenaming && <span style={{ fontSize: 10, color: T.textMuted }}>{open ? "▲" : "▼"}</span>}
                    </button>
                    {!isRenaming && (
                      <button onClick={() => setColorPickerFolder(o => o === f ? null : f)} title="Folder color" style={{ width: 14, height: 14, borderRadius: "50%", background: folderColors[f] || "transparent", border: `1.5px solid ${folderColors[f] || T.textMuted}`, cursor: "pointer", flexShrink: 0, padding: 0 }} />
                    )}
                    {!isRenaming && (
                      <button onClick={() => startRenameFolder(f)} title="Rename folder" style={{ background: "none", border: "none", cursor: "pointer", color: T.textMuted, flexShrink: 0, padding: 4, display: "flex" }}>
                        <svg width="13" height="13" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M9.5 2.5l2 2-6.5 6.5H3v-2z" /></svg>
                      </button>
                    )}
                    {!isRenaming && (
                      <button onClick={() => deleteFolder(f)} title="Delete folder" style={{ background: "none", border: "none", cursor: "pointer", color: T.textMuted, fontSize: 15, lineHeight: 1, flexShrink: 0, padding: "0 4px" }}>×</button>
                    )}
                  </div>
                  {colorPickerFolder === f && (
                    <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "0 14px 10px", borderTop: `1px solid ${T.border}`, paddingTop: 10 }}>
                      {FOLDER_COLORS.map(c => (
                        <button key={c} onClick={() => { setFolderColor(f, folderColors[f] === c ? null : c); setColorPickerFolder(null); }} style={{ width: 18, height: 18, borderRadius: "50%", background: c, border: folderColors[f] === c ? "2px solid #1e293b" : "2px solid transparent", cursor: "pointer" }} />
                      ))}
                    </div>
                  )}
                  {/* Also a drop target — not just the title bar above — so dropping a dragged
                      set anywhere in the expanded box files it here, no need to hit the title. */}
                  {open && <div data-drop-folder={f} style={{ borderTop: `1px solid ${T.border}`, background: dragOverFolder === f ? (isDark ? col.primary + "0c" : col.light) : "transparent" }}>{items.map((s, i) => row(s, i, i > 0))}</div>}
                </div>
              );
            })}
            {(unfiled.length > 0 || draggedSetId) && (
              <div
                data-drop-folder=""
                style={{ border: `1px solid ${dragOverFolder === "" ? col.primary : T.border}`, borderRadius: 8, overflow: "hidden" }}
              >
                {unfiled.length > 0 ? unfiled.map((s, i) => row(s, i, i > 0)) : (
                  <div style={{ padding: "10px 14px", fontSize: 12, color: T.textMuted, background: dragOverFolder === "" ? (isDark ? col.primary + "14" : col.light) : "transparent" }}>Drop here to unfile</div>
                )}
              </div>
            )}
            {filtered.length === 0 && <EmptyState T={T} col={col} title="No sets here yet" hint="Create one, or build a deck from the Resource Bin or your notes." />}
          </div>
        );
      })() : (() => {
        const card = (s, i) => {
          const total = s.cards.length;
          const mastPct = total ? Math.round((s.cards.filter(c => c.confidence >= 2).length / total) * 100) : 0;
          // Cards that were studied before and have come due again — the SRS's "review these now"
          // signal. New, never-studied cards aren't counted here, so a brand-new set reads 0 due.
          const dueCount = s.cards.filter(c => c.dueDate && isCardDue(c)).length;
          const isSelected = selectedSetIds.has(s.id);
          return (
            <div key={s.id} className="card rise" data-set-id={s.id}
              onPointerDown={startDrag(s.id, (selectMode && isSelected && selectedSetIds.size > 1) ? `${selectedSetIds.size} sets` : s.title)}
              // Not wrapped in guardClick here — see the matching comment in the Bin's file
              // row. Nothing else competes for a click on this card while in Select mode.
              onClick={selectMode ? (e => { if (!e.target.closest("button, a, input, textarea, select")) toggleSetSelected(s.id); }) : undefined}
              style={{
                background: T.surface, borderRadius: 16, padding: "16px 16px 16px 20px", position: "relative", overflow: "hidden", animationDelay: `${i * 45}ms`,
                opacity: (draggedSetId === s.id || (draggedSetId && selectMode && selectedSetIds.has(draggedSetId) && isSelected)) ? 0.4 : 1,
                cursor: selectMode ? "pointer" : "grab", touchAction: "none", userSelect: "none", WebkitUserSelect: "none",
              }}>
              <div style={{ position: "absolute", left: 0, top: 0, bottom: 0, width: 5, background: s.color }} />
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: 10, gap: 10 }}>
                <div style={{ display: "flex", alignItems: "flex-start", gap: 10, minWidth: 0 }}>
                  {selectMode && (
                    <button
                      onClick={e => { e.stopPropagation(); toggleSetSelected(s.id); }}
                      title={isSelected ? "Deselect" : "Select"}
                      style={{
                        width: 20, height: 20, borderRadius: "50%", flexShrink: 0, padding: 0, marginTop: 6,
                        border: `2px solid ${isSelected ? col.primary : T.border}`, background: isSelected ? col.primary : "transparent",
                        cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center",
                      }}
                    >
                      {isSelected && <svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="#fff" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round"><path d="M2.5 6.3l2.6 2.6L9.5 3.6" /></svg>}
                    </button>
                  )}
                  <div style={{ width: 32, height: 32, borderRadius: 9, flexShrink: 0, display: "flex", alignItems: "center", justifyContent: "center", background: `${s.color}1f`, color: s.color, fontWeight: 800, fontSize: 13 }}>
                    {(s.subject || "?").slice(0, 1).toUpperCase()}
                  </div>
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontWeight: 700, fontSize: 15, color: T.text }}>{s.title}</div>
                    <div style={{ fontSize: 12, color: T.textMuted, marginTop: 2 }}>{s.cards.length} cards{s.folder ? ` — ${s.folder}` : ""} — {s.subject}</div>
                  </div>
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
                  {dueCount > 0 && <span title={`${dueCount} card${dueCount === 1 ? "" : "s"} due for review`} style={{ fontSize: 11, fontWeight: 700, color: "#d97706", background: isDark ? "#d9770622" : "#fffbeb", padding: "2px 8px", borderRadius: 20 }}>{dueCount} due</span>}
                  <div className="stat-num" style={{ fontSize: 13, color: "#16a34a", fontWeight: 700 }}>{mastPct}%</div>
                </div>
              </div>
              <div style={{ background: isDark ? "#ffffff14" : "#eef2f7", borderRadius: 6, height: 6, marginBottom: 14 }}>
                <div style={{ width: `${mastPct}%`, background: "#16a34a", height: 6, borderRadius: 6, transition: "width 0.4s" }} />
              </div>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                <Btn col={col} onClick={() => startStudy(s)} style={{ padding: "8px 18px" }}>Start {active.label}</Btn>
                <div style={{ marginLeft: "auto", position: "relative" }}>
                  <button
                    onClick={(e) => {
                      if (openMenu === s.id) { setOpenMenu(null); return; }
                      const r = e.currentTarget.getBoundingClientRect();
                      setMenuPos({ top: r.bottom + 4, left: r.right - 120 });
                      setOpenMenu(s.id);
                    }}
                    title="More actions"
                    style={{ width: 32, height: 32, borderRadius: 8, background: "none", border: "none", cursor: "pointer", color: T.textMuted, display: "flex", alignItems: "center", justifyContent: "center" }}
                  >
                    <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><circle cx="8" cy="3" r="1.4" /><circle cx="8" cy="8" r="1.4" /><circle cx="8" cy="13" r="1.4" /></svg>
                  </button>
                  {openMenu === s.id && createPortal(
                    <div data-menu-root style={{ position: "fixed", top: menuPos.top, left: menuPos.left, zIndex: 400, background: T.surface, border: `1px solid ${T.border}`, borderRadius: 10, boxShadow: "var(--sh-lg)", overflow: "hidden", minWidth: 120, animation: "dropIn 0.15s ease both" }}>
                      <button onClick={() => { onEditSet(s.id); setOpenMenu(null); }} style={{ display: "block", width: "100%", textAlign: "left", padding: "9px 14px", background: "none", border: "none", cursor: "pointer", fontSize: 13, fontWeight: 600, color: T.text }}>Edit</button>
                      <button onClick={() => { setShareTarget(s); setOpenMenu(null); }} style={{ display: "block", width: "100%", textAlign: "left", padding: "9px 14px", background: "none", border: "none", cursor: "pointer", fontSize: 13, fontWeight: 600, color: T.text }}>Share</button>
                      <button onClick={() => { resetSetProgress(s.id); setOpenMenu(null); }} style={{ display: "block", width: "100%", textAlign: "left", padding: "9px 14px", background: "none", border: "none", cursor: "pointer", fontSize: 13, fontWeight: 600, color: T.text }}>Reset progress</button>
                      <button onClick={() => { setOpenMenu(null); requestConfirm({ title: `Delete "${s.title}"?`, message: `All ${s.cards.length} card${s.cards.length === 1 ? "" : "s"} in it go too. This can't be undone.`, confirmLabel: "Delete", kind: "delete-set", onConfirm: () => { setSets(prev => prev.filter(x => x.id !== s.id)); addNotification("Set deleted"); } }); }} style={{ display: "block", width: "100%", textAlign: "left", padding: "9px 14px", background: "none", border: "none", cursor: "pointer", fontSize: 13, fontWeight: 600, color: "#ef4444" }}>Delete</button>
                    </div>,
                    document.body
                  )}
                </div>
              </div>
            </div>
          );
        };
        return (
          <div onPointerDown={startMarquee} style={{ display: "flex", flexDirection: "column", gap: 12, position: "relative" }}>
            {folderNames.map(f => {
              const items = filtered.filter(s => (s.folder || "").trim() === f);
              const open = isFolderOpen(f);
              const isRenaming = renamingFolder === f;
              return (
                <div key={f} className="card" style={{ borderRadius: 16, overflow: "hidden", outline: dragOverFolder === f ? `2px solid ${col.primary}` : "none" }}>
                  <div
                    data-drop-folder={f}
                    style={{ display: "flex", alignItems: "center", gap: 6, padding: "10px 12px 10px 16px", background: dragOverFolder === f ? (isDark ? col.primary + "14" : col.light) : "transparent" }}
                  >
                    <button onClick={() => !isRenaming && setExpandedFolder(o => o === f ? null : f)} style={{ flex: 1, minWidth: 0, display: "flex", alignItems: "center", gap: 10, padding: "4px 0", background: "none", border: "none", cursor: isRenaming ? "default" : "pointer", textAlign: "left" }}>
                      <div style={{ width: 32, height: 32, borderRadius: 9, flexShrink: 0, display: "flex", alignItems: "center", justifyContent: "center", background: folderColors[f] ? folderColors[f] + "22" : col.light, color: folderColors[f] || col.primary }}>
                        <TablerIcon id="bin" size={16} color={folderColors[f] || col.primary} />
                      </div>
                      {isRenaming ? (
                        <input
                          autoFocus value={folderRenameDraft} onChange={e => setFolderRenameDraft(e.target.value)}
                          onClick={e => e.stopPropagation()}
                          onKeyDown={e => { if (e.key === "Enter") commitRenameFolder(f); if (e.key === "Escape") setRenamingFolder(null); }}
                          onBlur={() => commitRenameFolder(f)}
                          style={{ flex: 1, minWidth: 0, fontSize: 14, fontWeight: 700, color: T.text, background: T.inputBg, border: `1px solid ${col.primary}`, borderRadius: 6, padding: "4px 8px", outline: "none" }}
                        />
                      ) : (
                        <span style={{ fontWeight: 700, fontSize: 15, color: T.text, flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{f}</span>
                      )}
                      {!isRenaming && <span style={{ fontSize: 12, color: T.textMuted, flexShrink: 0 }}>{items.length} set{items.length !== 1 ? "s" : ""}</span>}
                      {!isRenaming && <span style={{ fontSize: 11, color: T.textMuted, flexShrink: 0 }}>{open ? "▲" : "▼"}</span>}
                    </button>
                    {!isRenaming && (
                      <button onClick={() => setColorPickerFolder(o => o === f ? null : f)} title="Folder color" style={{ width: 16, height: 16, borderRadius: "50%", background: folderColors[f] || "transparent", border: `1.5px solid ${folderColors[f] || T.textMuted}`, cursor: "pointer", flexShrink: 0, padding: 0 }} />
                    )}
                    {!isRenaming && (
                      <button onClick={() => startRenameFolder(f)} title="Rename folder" style={{ background: "none", border: "none", cursor: "pointer", color: T.textMuted, flexShrink: 0, padding: 6, display: "flex" }}>
                        <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M9.5 2.5l2 2-6.5 6.5H3v-2z" /></svg>
                      </button>
                    )}
                    {!isRenaming && (
                      <button onClick={() => deleteFolder(f)} title="Delete folder" style={{ background: "none", border: "none", cursor: "pointer", color: T.textMuted, fontSize: 18, lineHeight: 1, flexShrink: 0, padding: "0 6px" }}>×</button>
                    )}
                  </div>
                  {colorPickerFolder === f && (
                    <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "0 16px 14px" }}>
                      {FOLDER_COLORS.map(c => (
                        <button key={c} onClick={() => { setFolderColor(f, folderColors[f] === c ? null : c); setColorPickerFolder(null); }} style={{ width: 20, height: 20, borderRadius: "50%", background: c, border: folderColors[f] === c ? "2px solid #1e293b" : "2px solid transparent", cursor: "pointer" }} />
                      ))}
                    </div>
                  )}
                  {/* Also a drop target — not just the title bar above — so dropping a dragged
                      set anywhere in the expanded box files it here, no need to hit the title. */}
                  {open && <div data-drop-folder={f} style={{ padding: "0 14px 14px", display: "flex", flexDirection: "column", gap: 12, background: dragOverFolder === f ? (isDark ? col.primary + "0c" : col.light) : "transparent" }}>{items.map((s, i) => card(s, i))}</div>}
                </div>
              );
            })}
            {(unfiled.length > 0 || draggedSetId) && (
              <div
                data-drop-folder=""
                style={{ display: "flex", flexDirection: "column", gap: 12, borderRadius: 16, outline: dragOverFolder === "" ? `2px dashed ${col.primary}` : "none", padding: dragOverFolder === "" ? 4 : 0 }}
              >
                {unfiled.length > 0 ? unfiled.map((s, i) => card(s, i)) : (
                  <div style={{ padding: 16, textAlign: "center", fontSize: 12, color: T.textMuted, background: T.surface, borderRadius: 16 }}>Drop here to unfile</div>
                )}
              </div>
            )}
            {filtered.length === 0 && <EmptyState T={T} col={col} title="No sets here yet" hint="Create one, or build a deck from the Resource Bin or your notes." />}
          </div>
        );
      })()}

      <DragGhost ghostPos={ghostPos} label={draggedLabel} col={col} T={T} />
      <MarqueeOverlay box={marqueeBox} col={col} isDark={isDark} />

      {shareMenu.rendered && (
        <div onClick={() => setShareTarget(null)} style={{ position: "fixed", inset: 0, zIndex: 400, background: "rgba(0,0,0,0.55)", display: "flex", alignItems: "center", justifyContent: "center", padding: 20, animation: `${shareMenu.closing ? "backdropOut" : "backdropIn"} 0.2s ease both` }}>
          <div onClick={e => e.stopPropagation()} style={{ width: "min(420px, 100%)", background: T.surface, border: `1px solid ${T.border}`, borderRadius: 20, padding: 22, boxShadow: "var(--sh-lg)", animation: `${shareMenu.closing ? "modalOut" : "modalIn"} 0.22s cubic-bezier(.22,.61,.36,1) both` }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: 16 }}>
              <div style={{ fontWeight: 700, fontSize: 18, color: T.text }}>Share &quot;{shareTarget?.title}&quot;</div>
              <button onClick={() => setShareTarget(null)} style={{ background: "none", border: "none", cursor: "pointer", color: T.textMuted, fontSize: 20, lineHeight: 1, padding: 4 }}>×</button>
            </div>
            <div style={{ fontSize: 12, color: T.textMuted, marginBottom: 14, lineHeight: 1.5 }}>Anyone with the link can import a copy of this set into their own Library — no account needed.</div>
            <Btn col={col} onClick={() => shareTarget && copyShareLink(shareTarget)} style={{ width: "100%", padding: 12, marginBottom: 18 }}>Copy share link</Btn>
            <div style={{ fontWeight: 700, fontSize: 13, color: T.text, marginBottom: 4 }}>Public in Explore</div>
            <div style={{ fontSize: 11, color: T.textMuted, marginBottom: 12 }}>Public sets show up for other students browsing Explore. Private sets stay just for you.</div>
            <div style={{ display: "flex", gap: 8 }}>
              <button onClick={() => shareTarget && setSetPublic(shareTarget, false)} style={{ flex: 1, padding: "8px 12px", borderRadius: 10, border: "none", cursor: "pointer", fontSize: 12, fontWeight: 700, background: !shareTarget?.public ? col.primary : (isDark ? col.primary + "1f" : T.surface2), color: !shareTarget?.public ? "#fff" : T.text }}>Private</button>
              <button onClick={() => shareTarget && setSetPublic(shareTarget, true)} style={{ flex: 1, padding: "8px 12px", borderRadius: 10, border: "none", cursor: "pointer", fontSize: 12, fontWeight: 700, background: shareTarget?.public ? col.primary : (isDark ? col.primary + "1f" : T.surface2), color: shareTarget?.public ? "#fff" : T.text }}>Public</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// ============================================================
// CREATE SET PAGE
// ============================================================
function CreateSetPage({ sets, setSets, folders, createFolder, col, isDark, T, navigate, earnBadge, addNotification, editSet, onDoneEdit, setBinFiles, trackEvent }) {
  const minimal = useContext(MinimalModeContext);
  const isEditing = !!editSet;
  const [title, setTitle] = useState(editSet ? editSet.title : "");
  const [subject, setSubject] = useState(editSet ? (editSet.subject || "Science") : "Science");
  const [folder, setFolder] = useState(editSet ? (editSet.folder || "") : "");
  const [color, setColor] = useState(editSet ? (editSet.color || "#60a5fa") : "#60a5fa");
  const [cards, setCards] = useState(editSet ? editSet.cards.map(c => ({ ...c })) : [{ term: "", def: "" }, { term: "", def: "" }]);
  // A picture on a card — a diagram, a map, a photo of the actual thing — shown alongside the
  // term/definition wherever the card is studied. One shared hidden file input handles every
  // row; cardImageTargetIdx tracks which row's "+ image" button was actually clicked.
  const cardImageInputRef = useRef(null);
  const [cardImageTargetIdx, setCardImageTargetIdx] = useState(null);
  const pickCardImage = (i) => { setCardImageTargetIdx(i); cardImageInputRef.current?.click(); };
  const onCardImageChosen = async (e) => {
    const file = e.target.files[0];
    e.target.value = "";
    const i = cardImageTargetIdx;
    if (!file || i === null) return;
    try {
      const { base64, mediaType } = await resizeImageForAI(file, 900, 0.82);
      setCards(prev => prev.map((c, j) => j === i ? { ...c, image: `data:${mediaType};base64,${base64}` } : c));
    } catch { addNotification("Couldn't add that image."); }
  };
  // Re-sync the form whenever a different set is opened for editing (or Create Set is
  // reopened fresh for a new one) — otherwise the previous set's data would linger.
  const loadedSetId = useRef(editSet ? editSet.id : null);
  useEffect(() => {
    const nextId = editSet ? editSet.id : null;
    if (nextId === loadedSetId.current) return;
    loadedSetId.current = nextId;
    setTitle(editSet ? editSet.title : "");
    setSubject(editSet ? (editSet.subject || "Science") : "Science");
    setFolder(editSet ? (editSet.folder || "") : "");
    setColor(editSet ? (editSet.color || "#60a5fa") : "#60a5fa");
    setCards(editSet ? editSet.cards.map(c => ({ ...c })) : [{ term: "", def: "" }, { term: "", def: "" }]);
  }, [editSet]);

  // Paste-import — the fastest way to get an existing list in (typed notes, a Quizlet export,
  // a study guide). One card per line; term and definition separated by a Tab (Quizlet's copy
  // format), a comma, or a dash. Cards land in the editable list below, same as everything else.
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasteText, setPasteText] = useState("");
  const parsePastedCards = (raw) => {
    const lines = String(raw || "").split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    if (!lines.length) return [];
    // Pick whichever separator shows up in the most lines; on a tie, earlier in this list wins.
    // Order matters: a Tab (Quizlet's copy format) or a spaced dash is a deliberate delimiter,
    // whereas commas and colons often live inside the definition itself — so those rank lower and
    // only win when they're clearly the intended separator. Split on the FIRST occurrence so a
    // definition that also contains commas/dashes stays intact.
    const seps = [/\t/, /\s[–—-]\s/, /,/, /\s*:\s/];
    let best = null, bestCount = 0;
    for (const re of seps) {
      const count = lines.filter(l => re.test(l)).length;
      if (count > bestCount) { bestCount = count; best = re; }
    }
    if (!best) return [];
    const out = [];
    for (const line of lines) {
      const m = line.match(best);
      if (!m) continue;
      const at = line.indexOf(m[0]);
      const term = line.slice(0, at).trim();
      const def = line.slice(at + m[0].length).trim();
      if (term && def) out.push({ term, def });
    }
    return out;
  };
  const importPasted = () => {
    const parsed = parsePastedCards(pasteText);
    if (!parsed.length) { addNotification("Couldn't find term/definition pairs — put a Tab, comma, or dash between them."); return; }
    setCards(prev => {
      const kept = prev.filter(c => (c.term || "").trim() || (c.def || "").trim());
      return [...kept, ...parsed];
    });
    setPasteText(""); setPasteOpen(false);
    addNotification(`Added ${parsed.length} card${parsed.length === 1 ? "" : "s"} from your list.`);
  };

  // Generate with AI — either a typed topic or an uploaded file goes in, a starter deck
  // comes out, still fully editable below before saving. The two are mutually exclusive:
  // picking a file clears the topic and vice versa.
  const [mode, setMode] = useState("manual"); // "manual" | "ai"
  const [topic, setTopic] = useState("");
  const [uploadedFile, setUploadedFile] = useState(null); // raw File, when generating from an upload instead
  const [generating, setGenerating] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const cameraInputRef = useRef(null);
  const canUseNativeCamera = useCanUseNativeCamera();
  const [showCamera, setShowCamera] = useState(false);
  const fileInputRef = useRef(null);
  const folderInputRef = useRef(null);
  // The drop zone's own click picks files; press-and-hold (or right-click) picks a whole
  // folder instead — see useFileOrFolderPress.
  const fileOrFolderPress = useFileOrFolderPress(
    () => fileInputRef.current?.click(),
    () => folderInputRef.current?.click(),
  );
  const readBase64 = (file) => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result.split(",")[1]); r.onerror = rej; r.readAsDataURL(file); });
  // Same as Bin's and Notes' uploaders — whatever comes in here also lands in the Resource
  // Bin, so a file uploaded while making a set is still there later.
  const applyUploadedFile = (f) => {
    if (!f) return;
    setUploadedFile(f);
    setTopic("");
    if (setBinFiles) {
      const id = "f" + Date.now();
      setBinFiles(prev => [{ id, name: f.name, size: f.size, type: f.type, url: URL.createObjectURL(f), file: f, dataUrl: null, annotation: "", marks: [], folder: "", added: new Date().toLocaleDateString() }, ...prev]);
      // Fills in the persistable content in the background so this file is still in the bin
      // (readable, not just listed) after a reload — see fileToDataUrl's comment for why.
      fileToDataUrl(f).then(dataUrl => {
        setBinFiles(prev => prev.map(x => x.id === id ? { ...x, dataUrl } : x));
      }).catch(() => {});
    }
  };
  // Only one file at a time actually drives deck generation here, but dropping/picking a whole
  // folder shouldn't just discard everything past the first — every other file in it still lands
  // straight in the Bin, same as if it had been uploaded there directly.
  const addExtraBinFiles = (files) => {
    if (!setBinFiles || !files.length) return;
    const stamp = new Date().toLocaleDateString();
    const newFiles = files.map((f, i) => ({ id: "f" + Date.now() + i, name: f.name, size: f.size, type: f.type, url: URL.createObjectURL(f), file: f, dataUrl: null, annotation: "", marks: [], folder: "", added: stamp }));
    setBinFiles(prev => [...newFiles, ...prev]);
    newFiles.forEach(nf => {
      fileToDataUrl(nf.file).then(dataUrl => {
        setBinFiles(prev => prev.map(x => x.id === nf.id ? { ...x, dataUrl } : x));
      }).catch(() => {});
    });
  };
  const applyUploadedFiles = (files) => {
    const list = Array.from(files || []).filter(Boolean);
    if (!list.length) return;
    applyUploadedFile(list[0]);
    if (list.length > 1) {
      addExtraBinFiles(list.slice(1));
      addNotification(`"${list[0].name}" will generate the deck — the other ${list.length - 1} file${list.length - 1 === 1 ? "" : "s"} went straight to your Bin.`);
    }
  };
  // Multi-select so a folder's worth of files picked from within the native dialog (not just
  // a single file) all come in at once — no separate folder-only picker needed for that.
  const pickFile = (e) => {
    const files = e.target.files;
    e.target.value = ""; // allow re-selecting the same file(s) later
    applyUploadedFiles(files);
  };
  // Dropping a file anywhere on this page (not just the small AI-mode drop box) means the
  // student wants to generate from it — switch into AI mode for them rather than making them
  // click it first.
  const { active: pageDropActive, zoneProps: pageDropZoneProps } = usePageFileDrop((dataTransfer) => {
    if (mode !== "ai") setMode("ai");
    filesFromDataTransfer(dataTransfer).then(applyUploadedFiles);
  });
  const DECK_SCHEMA = "Return ONLY a JSON array: [{\"term\":\"...\",\"def\":\"...\"}]. Cover EVERY key term, concept, date, formula, and fact a student would need to know — the small details too, not just headlines. Make as many cards as the material actually warrants: thin material may only need a handful, but rich material can easily need 20, 30, or more — never stop early or pad to hit some round number, and never leave something out just to keep the count down. No markdown, no extra text. " + MATH_LATEX_RULE;
  const generate = async () => {
    if ((!topic.trim() && !uploadedFile) || generating) return;
    setGenerating(true);
    try {
      let built;
      let derivedTitle = topic.trim();
      if (uploadedFile) {
        derivedTitle = uploadedFile.name.replace(/\.[^/.]+$/, "");
        const kind = fileKind(uploadedFile);
        const tooLarge = mediaTooLargeReason(uploadedFile, kind);
        if (tooLarge) {
          addNotification(tooLarge);
          setGenerating(false);
          return;
        }
        if (isMediaKind(kind)) {
          const noun = mediaNoun(kind);
          const verb = kind.image ? "Read everything in the image — if it looks rotated or sideways, mentally reorient it and read it correctly anyway instead of treating it as unreadable" : `Listen to (and, if it's a video, watch) the entire ${noun}`;
          // Photos are downscaled before ever leaving the browser — see resizeImageForAI's
          // comment for why a full-size phone photo made this call (and the fact-check pass
          // below, which re-sends the same data) unreasonably slow.
          const { base64, mediaType } = kind.image
            ? await resizeImageForAI(uploadedFile)
            : { base64: await readBase64(uploadedFile), mediaType: uploadedFile.type };
          const resp = await fetch(AI_ENDPOINT, {
            method: "POST", headers: await aiHeaders(),
            body: JSON.stringify({
              model: "claude-sonnet-4-6", max_tokens: 2000,
              system: `You build a study flashcard deck from the study material in a ${noun}. ${verb} and cover the key terms, concepts, dates, formulas, and facts — the small details too, not just headlines. ` + NO_HALLUCINATION_RULE + " " + DECK_SCHEMA,
              messages: [{ role: "user", content: [{ type: kind.image ? "image" : "media", source: { type: "base64", media_type: mediaType, data: base64 } }, { type: "text", text: `Build a flashcard deck from this ${noun}.` }] }],
            }),
          });
          const data = await resp.json();
          if (!resp.ok) throw new Error(data?.error?.message || `AI request failed (${resp.status})`);
          built = parseAiJson(data.content?.[0]?.text);
          built = kind.image
            ? await factCheckAgainstSource(built, { image: base64, mediaType })
            : await factCheckAgainstSource(built, { media: base64, mediaType, kind: kind.video ? "video" : "audio" });
        } else {
          const unsupported = unsupportedFormatReason(uploadedFile);
          const content = unsupported ? "" : await extractFileText(uploadedFile);
          const scannedImages = (!unsupported && !content && kind.label === "PDF") ? await scannedPdfPageImages(uploadedFile) : [];
          if (content && content.trim().length >= 20) {
            const system = "You build a study flashcard deck from the student's own study material — cover the small details, not just the headlines. " + NO_HALLUCINATION_RULE + " " + DECK_SCHEMA;
            const out = await callAI(system, `Material title: "${uploadedFile.name}"\n\nContent:\n${content}`, 3000);
            built = parseAiJson(out);
            built = await factCheckAgainstSource(built, { text: content });
          } else if (scannedImages.length) {
            // No text layer — a scan/photo saved as PDF, not actually unreadable. See scannedPdfPageImages.
            const system = "You build a study flashcard deck from the study material shown in the attached scanned page image(s). Read everything in them and cover the key terms, concepts, dates, formulas, and facts — the small details too, not just headlines. " + NO_HALLUCINATION_RULE + " " + DECK_SCHEMA;
            const blocks = scannedImages.map(img => ({ type: "image", source: { type: "base64", media_type: "image/png", data: img } }));
            const resp = await fetch(AI_ENDPOINT, {
              method: "POST", headers: await aiHeaders(),
              body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 3000, system, messages: [{ role: "user", content: [...blocks, { type: "text", text: `Build a flashcard deck from this scanned document ("${uploadedFile.name}").` }] }] }),
            });
            const data = await resp.json();
            if (!resp.ok) throw new Error(data?.error?.message || `AI request failed (${resp.status})`);
            built = parseAiJson(data.content?.[0]?.text);
            built = await factCheckAgainstSource(built, { blocks });
          } else {
            // Couldn't read real text from this file — either a format with no real parser
            // (unsupported explains exactly which and what to do) or a scanned PDF whose pages
            // failed to render. Generating from just the filename/topic here would mean
            // inventing content with zero grounding in what the student actually uploaded —
            // that's how the hallucination happened. But dead-ending on an error here instead
            // of doing anything felt broken too — so land in manual mode with a blank deck and
            // the title already filled in, same as the Resource Bin already does, ready to
            // type into immediately instead of a dead end.
            addNotification(unsupported || `Couldn't read the actual content of "${uploadedFile.name}" — add cards manually below so nothing gets invented.`);
            setCards([{ term: "", def: "" }, { term: "", def: "" }]);
            if (!title.trim()) setTitle(derivedTitle);
            setMode("manual");
            setGenerating(false);
            return;
          }
        }
      } else {
        const system = "You build a study flashcard deck for a student on the topic they give you. " + DECK_SCHEMA;
        const out = await callAI(system, `Build a flashcard deck for: "${topic.trim()}"`, 2000);
        built = parseAiJson(out);
      }
      built = (Array.isArray(built) ? built : []).filter(c => c && c.term && c.def).map(c => ({ term: String(c.term), def: String(c.def) }));
      if (!built.length) throw new Error("empty");
      setCards(built);
      if (!title.trim()) setTitle(derivedTitle);
      setMode("manual"); // drop into the normal editable list so they can review/tweak it
      addNotification(`Generated ${built.length} cards — review them below, then save.`);
    } catch (err) {
      // A real server/API error (bad key, rate limit) has an actual message worth showing —
      // "try rephrasing" is actively misleading if rephrasing was never going to help.
      const msg = err?.message && err.message !== "empty" && err.message !== "unreadable file" ? err.message : null;
      addNotification(msg || (uploadedFile ? "Couldn't read that file — try another, or add cards manually." : "Couldn't generate a deck for that — try rephrasing, or add cards manually."));
    }
    setGenerating(false);
  };

  // Wipes the whole draft — title, subject, folder, color, every card, and whatever's in the
  // AI panel — so a generated deck that missed the mark can be thrown out and started over
  // instead of clearing each field or deleting cards one at a time. Creating a new set only;
  // deleting an already-saved one is a separate action from the Library's own menu.
  const hasDraftContent = title.trim() || topic.trim() || uploadedFile || cards.some(c => c.term.trim() || c.def.trim());
  const clearDraft = () => {
    setTitle(""); setSubject("Science"); setFolder(""); setColor("#60a5fa");
    setCards([{ term: "", def: "" }, { term: "", def: "" }]);
    setTopic(""); setUploadedFile(null); setMode("manual");
    addNotification("Cleared — start fresh whenever you're ready.");
  };

  const save = () => {
    if (!title.trim() || cards.filter(c => c.term.trim()).length === 0) { addNotification("Add a title and at least one card!"); return; }
    if (folder.trim()) createFolder(folder, { silent: true }); // typing a new folder name here registers it, same as using "+ Folder" in the Library
    const kept = cards.filter(c => c.term.trim());
    if (isEditing) {
      const updatedSet = {
        ...editSet, title: title.trim(), subject, folder, color,
        cards: kept.map((c, i) => c.id ? { ...c, term: c.term, def: c.def, image: c.image || null } : { term: c.term, def: c.def, image: c.image || null, id: "c" + Date.now() + i, confidence: 0 }),
      };
      setSets(prev => prev.map(x => x.id === editSet.id ? updatedSet : x));
      addNotification("Set updated");
      onDoneEdit && onDoneEdit();
      navigate("library");
      return;
    }
    const newSet = {
      id: "s" + Date.now(), title: title.trim(), subject, folder, color,
      cards: kept.map((c, i) => ({ term: c.term, def: c.def, image: c.image || null, id: "c" + Date.now() + i, confidence: 0 }))
    };
    setSets(prev => [newSet, ...prev]);
    trackEvent("set_created", { source: uploadedFile ? "create_set_upload" : "create_set_manual", cardCount: newSet.cards.length });
    earnBadge("b1");
    if (sets.length >= 6) earnBadge("b5");
    addNotification("Set created! +15 XP");
    navigate("library");
  };

  const selStyle = { padding: "9px 12px", borderRadius: 9, border: `1px solid ${T.border}`, background: T.inputBg, color: T.inputColor, fontSize: 13 };

  return (
    <div {...(isEditing ? {} : pageDropZoneProps)} style={{ padding: 24, maxWidth: 720, margin: "0 auto", position: "relative" }}>
      {pageDropActive && (
        <div style={{ position: "fixed", inset: 0, zIndex: 300, display: "flex", alignItems: "center", justifyContent: "center", pointerEvents: "none", background: isDark ? "rgba(0,0,0,0.45)" : "rgba(255,255,255,0.6)" }}>
          <div style={{ padding: "16px 28px", borderRadius: 16, border: `2px dashed ${col.primary}`, background: isDark ? col.primary + "18" : "#fff" }}>
            <div style={{ fontSize: 14.5, fontWeight: 700, color: col.primary }}>Drop to generate a set from this file</div>
          </div>
        </div>
      )}
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 20, gap: 12 }}>
        <div className={minimal ? "display-face" : ""} style={{ fontWeight: 700, fontSize: minimal ? 28 : 20, color: T.text }}>{isEditing ? "Edit Set" : "Create New Set"}</div>
        {!isEditing && hasDraftContent && (
          <button onClick={clearDraft} style={{ background: "none", border: "none", cursor: "pointer", color: "#ef4444", fontSize: 12, fontWeight: 600, flexShrink: 0 }}>Clear everything</button>
        )}
      </div>

      {!isEditing && (
        <div style={{ display: "flex", gap: 6, marginBottom: 14 }}>
          {[{ id: "manual", label: "Write manually" }, { id: "ai", label: "Generate with AI" }].map(t => (
            <button key={t.id} onClick={() => setMode(t.id)} style={{
              flex: 1, padding: "9px 14px", borderRadius: minimal ? 6 : 10, border: "none", cursor: "pointer", fontSize: 13, fontWeight: 600,
              background: mode === t.id ? col.primary : (minimal ? "transparent" : (isDark ? col.primary + "1a" : col.light)),
              color: mode === t.id ? "#fff" : col.primary,
              ...(minimal && mode !== t.id ? { border: `1px solid ${T.border}`, color: T.textMuted } : {}),
            }}>{t.label}</button>
          ))}
        </div>
      )}

      {/* Name, subject, folder, color — set once, works the same whether you write cards
          manually or generate them with AI, instead of only appearing after generating. */}
      <div style={{ background: T.surface, borderRadius: 14, padding: 20, border: `1px solid ${T.border}`, marginBottom: 14 }}>
        <Input T={T} value={title} onChange={e => setTitle(e.target.value)} placeholder="Set title..." style={{ width: "100%", marginBottom: 12, fontWeight: 600, fontSize: 15 }} />
        <div style={{ display: "flex", gap: 10, marginBottom: STANDARD_SUBJECTS.includes(subject) ? 12 : 8 }}>
          <select value={STANDARD_SUBJECTS.includes(subject) ? subject : "Other"} onChange={e => setSubject(e.target.value === "Other" ? "" : e.target.value)} style={{ ...selStyle, flex: 1 }}>
            {STANDARD_SUBJECTS.map(s => <option key={s}>{s}</option>)}
            <option value="Other">Other</option>
          </select>
          <Input T={T} value={folder} onChange={e => setFolder(e.target.value)} placeholder="Folder (subject, or anything else)" list="folder-options" style={{ flex: 1 }} />
          <datalist id="folder-options">
            {folders.map(f => <option key={f} value={f} />)}
          </datalist>
        </div>
        {!STANDARD_SUBJECTS.includes(subject) && (
          <Input T={T} autoFocus value={subject} onChange={e => setSubject(e.target.value)} placeholder="Enter subject" style={{ width: "100%", marginBottom: 12 }} />
        )}
        <div style={{ display: "flex", gap: 8 }}>
          {["#60a5fa", "#4ade80", "#f97316", "#c084fc", "#fb7185", "#34d399"].map(c => (
            <button key={c} onClick={() => setColor(c)} style={{ width: 28, height: 28, borderRadius: "50%", background: c, border: color === c ? "3px solid #1e293b" : "2px solid transparent", cursor: "pointer" }} />
          ))}
        </div>
      </div>

      {mode === "ai" && !isEditing ? (
        <div style={{ background: T.surface, borderRadius: 14, padding: 20, border: `1px solid ${T.border}`, marginBottom: 14 }}>
          <div style={{ fontSize: 13, color: T.textMuted, marginBottom: 10 }}>What do you want to study? Be specific — the more detail, the better the deck.</div>
          <textarea value={topic} onChange={e => { setTopic(e.target.value); if (uploadedFile) setUploadedFile(null); }} placeholder='e.g. "The Krebs cycle" or "Spanish preterite vs imperfect tense"' rows={3} disabled={!!uploadedFile}
            style={{ width: "100%", padding: 12, borderRadius: 10, border: `1px solid ${T.border}`, background: T.inputBg, color: T.inputColor, fontSize: 13, resize: "none", marginBottom: 12, opacity: uploadedFile ? 0.5 : 1 }} />

          <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 12 }}>
            <div style={{ flex: 1, height: 1, background: T.border }} />
            <span style={{ fontSize: 11, color: T.textMuted, fontWeight: 600 }}>OR</span>
            <div style={{ flex: 1, height: 1, background: T.border }} />
          </div>

          <input ref={fileInputRef} type="file" multiple accept="image/*,.pdf,.doc,.docx,.ppt,.pptx,.txt,.md,.csv,.tsv,.xls,.xlsx" onChange={pickFile} style={{ display: "none" }} />
          <input ref={folderInputRef} type="file" webkitdirectory="" directory="" mozdirectory="" multiple onChange={pickFile} style={{ display: "none" }} />
          {uploadedFile ? (
            <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "10px 12px", borderRadius: 10, border: `1px solid ${T.border}`, background: T.inputBg, marginBottom: 12 }}>
              <span style={{ fontSize: 11, fontWeight: 700, color: fileKind(uploadedFile).color, flexShrink: 0 }}>{fileKind(uploadedFile).label}</span>
              <span style={{ fontSize: 13, color: T.text, flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{uploadedFile.name}</span>
              <button onClick={() => setUploadedFile(null)} title="Remove file" style={{ background: "none", border: "none", cursor: "pointer", color: T.textMuted, fontSize: 16, lineHeight: 1, flexShrink: 0 }}>×</button>
            </div>
          ) : (
            // Same drop-zone + camera pattern as the Resource Bin and Notes, so uploading
            // works the same way no matter which page you're on.
            <div style={{ display: "flex", gap: 10, marginBottom: 12, flexWrap: "wrap" }}>
              <div
                onDrop={e => { e.preventDefault(); setDragOver(false); filesFromDataTransfer(e.dataTransfer).then(applyUploadedFiles); }}
                onDragOver={e => { e.preventDefault(); setDragOver(true); }}
                onDragLeave={() => setDragOver(false)}
                {...fileOrFolderPress}
                title="Click to pick files — press and hold (or right-click) to pick a whole folder"
                style={{ flex: "2 1 220px", borderRadius: 16, padding: "20px 16px", textAlign: "center", cursor: "pointer", transition: "all 0.2s", border: `2px dashed ${dragOver ? col.primary : T.border}`, background: dragOver ? (isDark ? col.primary + "11" : col.light) : T.surface2 }}>
                <div style={{ fontSize: 13, fontWeight: 600, color: T.text }}>Drop a file (or a folder) here or click to upload</div>
                <div style={{ fontSize: 11, color: T.textMuted, marginTop: 3 }}>Notes, slides, a photo of a page…</div>
              </div>
              <div onClick={() => canUseNativeCamera ? cameraInputRef.current?.click() : setShowCamera(true)}
                style={{ flex: "1 1 140px", borderRadius: 16, padding: "20px 16px", textAlign: "center", cursor: "pointer", transition: "all 0.2s", border: `2px solid ${T.border}`, background: T.surface, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center" }}>
                <svg width="26" height="26" viewBox="0 0 30 30" fill="none" stroke={col.primary} strokeWidth="1.6" strokeLinecap="round" style={{ marginBottom: 6 }}><rect x="3" y="8" width="24" height="18" rx="3"/><circle cx="15" cy="17" r="5"/><path d="M11 8l1.5-3h5L18 8"/></svg>
                <div style={{ fontSize: 13, fontWeight: 600, color: T.text }}>Take a photo</div>
              </div>
            </div>
          )}

          <Btn col={col} onClick={generate} style={{ width: "100%", opacity: generating || (!topic.trim() && !uploadedFile) ? 0.6 : 1 }}>
            {generating ? <>Generating<Dots /></> : "Generate deck"}
          </Btn>
        </div>
      ) : (<>
      <div style={{ display: "flex", justifyContent: "flex-end", marginBottom: 8 }}>
        <button onClick={() => setPasteOpen(o => !o)} style={{ background: "none", border: "none", cursor: "pointer", color: col.primary, fontSize: 13, fontWeight: 600, padding: 4 }}>
          {pasteOpen ? "Close" : "⎘ Paste a list"}
        </button>
      </div>
      {pasteOpen && (
        <div style={{ background: T.surface, border: `1px solid ${T.border}`, borderRadius: 12, padding: 12, marginBottom: 12 }}>
          <div style={{ fontSize: 12, color: T.textMuted, marginBottom: 8, lineHeight: 1.5 }}>One card per line. Put a <b>Tab</b>, comma, or dash between the term and its definition. Pasting straight from Quizlet works.</div>
          <textarea
            value={pasteText}
            onChange={e => setPasteText(e.target.value)}
            placeholder={"Photosynthesis, how plants turn light into food\nMitochondria - the powerhouse of the cell"}
            rows={6}
            style={{ width: "100%", boxSizing: "border-box", resize: "vertical", background: T.surface2, color: T.text, border: `1px solid ${T.border}`, borderRadius: 10, padding: 10, fontSize: 13, fontFamily: "inherit", marginBottom: 8 }}
          />
          <div style={{ display: "flex", gap: 8 }}>
            <Btn col={col} onClick={importPasted} style={{ padding: "8px 16px" }}>Add cards</Btn>
            <button onClick={() => { setPasteOpen(false); setPasteText(""); }} style={{ background: "none", border: `1px solid ${T.border}`, borderRadius: 10, padding: "8px 16px", cursor: "pointer", color: T.textMuted, fontSize: 13 }}>Cancel</button>
          </div>
        </div>
      )}
      <div style={{ display: "flex", flexDirection: "column", gap: 8, marginBottom: 14 }}>
        {cards.map((card, i) => (
          <div key={i} style={{ background: T.surface, borderRadius: 12, padding: 12, border: `1px solid ${T.border}`, display: "flex", gap: 10, alignItems: "center" }}>
            <div style={{ width: 22, height: 22, background: isDark ? col.primary + "33" : col.light, borderRadius: 6, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 11, fontWeight: 700, color: col.primary, flexShrink: 0 }}>{i + 1}</div>
            <Input T={T} value={card.term} onChange={e => setCards(prev => prev.map((c, j) => j === i ? { ...c, term: e.target.value } : c))} placeholder="Term" style={{ flex: 1 }} />
            <Input T={T} value={card.def} onChange={e => setCards(prev => prev.map((c, j) => j === i ? { ...c, def: e.target.value } : c))} placeholder="Definition" style={{ flex: 2 }} />
            {card.image ? (
              <div style={{ position: "relative", flexShrink: 0 }}>
                <img src={card.image} alt="" style={{ width: 40, height: 40, borderRadius: 8, objectFit: "cover", display: "block" }} />
                <button onClick={() => setCards(prev => prev.map((c, j) => j === i ? { ...c, image: null } : c))} title="Remove image" style={{ position: "absolute", top: -6, right: -6, width: 16, height: 16, borderRadius: "50%", background: "#ef4444", color: "#fff", border: "none", cursor: "pointer", fontSize: 10, lineHeight: 1, display: "flex", alignItems: "center", justifyContent: "center", padding: 0 }}>×</button>
              </div>
            ) : (
              <button onClick={() => pickCardImage(i)} title="Add an image" style={{ width: 40, height: 40, borderRadius: 8, border: `1px dashed ${T.border}`, background: "none", cursor: "pointer", color: T.textMuted, flexShrink: 0, display: "flex", alignItems: "center", justifyContent: "center" }}>
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><rect x="2" y="3" width="12" height="10" rx="1.5" /><circle cx="5.5" cy="6.5" r="1" /><path d="M2 11l3.5-3 3 2.5L12 7l2 2" /></svg>
              </button>
            )}
            {cards.length > 1 && <button onClick={() => setCards(prev => prev.filter((_, j) => j !== i))} style={{ background: "none", border: "none", cursor: "pointer", color: "#ef4444", fontSize: 16, flexShrink: 0 }}>×</button>}
          </div>
        ))}
      </div>
      <input ref={cardImageInputRef} type="file" accept="image/*" style={{ display: "none" }} onChange={onCardImageChosen} />

      <div style={{ display: "flex", gap: 10 }}>
        <button onClick={() => setCards(prev => [...prev, { term: "", def: "" }])} style={{ flex: 1, padding: 10, background: T.surface2, border: `1px dashed ${T.border}`, borderRadius: 10, cursor: "pointer", fontSize: 13, color: T.textMuted }}>+ Add Card</button>
        <Btn col={col} onClick={save} style={{ flex: 1, padding: 10 }}>{isEditing ? "Save Changes" : "Save Set"}</Btn>
      </div>
      </>)}
      <input ref={cameraInputRef} type="file" accept="image/*" capture="environment" style={{ display: "none" }} onChange={e => { const f = e.target.files[0]; e.target.value = ""; if (f) applyUploadedFile(f); }} />
      <CameraCapture open={showCamera} col={col} isDark={isDark} T={T} onClose={() => setShowCamera(false)} onCapture={(file) => { setShowCamera(false); applyUploadedFile(file); }} />
    </div>
  );
}

// ============================================================
// STUDY PAGE
// ============================================================
function StudyPage({ set, mode, returnTo = "library", col, isDark, T, navigate, setSets, addXP, earnBadge, soundOn, addNotification, onSessionStart, setPerfectQuizCount, setSessionsCompleted, sendToTutor, onCardContextChange, flipCardSignal }) {
  const backLabel = returnTo === "notes" ? "Back to Notes" : "Back to Sets";
  // Fires once per study session (not per card/question): records the set as studied — for
  // Bookworm — and checks Night Owl, which only makes sense to test right as a session opens.
  useEffect(() => {
    onSessionStart && onSessionStart(set.id);
    const hour = new Date().getHours();
    if (hour >= 23 || hour < 4) earnBadge("b4"); // Night Owl
    if (hour >= 4 && hour < 6) earnBadge("b49"); // Early Bird (before 6 AM; 0–3 stays Night Owl)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [set.id]);

  return (
    <div style={{ padding: 20, maxWidth: 720, margin: "0 auto" }}>
      <button onClick={() => navigate(returnTo)} style={{ background: "none", border: "none", cursor: "pointer", color: col.primary, fontSize: 13, fontWeight: 600, marginBottom: 16, display: "flex", alignItems: "center", gap: 6 }}>
        <svg width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round"><polyline points="10,2 4,7 10,12"/></svg>
        {backLabel}
      </button>
      <div style={{ fontWeight: 700, fontSize: 17, marginBottom: 2, color: T.text }}>{set.title}</div>
      <div style={{ fontSize: 12, color: T.textMuted, marginBottom: 18 }}>{set.cards.length} cards — {{ flashcards: "Flashcards", test: "Test", match: "Match", learn: "Learn" }[mode] || mode}</div>
      {/* Keyed by set id (+ mode) so switching to a different or resized set — e.g. the Tutor
          regenerating a test with a new question count — actually resets local session state
          (built questions, index, score...) instead of an already-mounted component silently
          keeping its stale state while only the underlying set data changed. */}
      {mode === "flashcards" && <FlashcardMode key={set.id} set={set} setSets={setSets} addXP={addXP} earnBadge={earnBadge} sendToTutor={sendToTutor} onCardContextChange={onCardContextChange} flipCardSignal={flipCardSignal} col={col} isDark={isDark} T={T} soundOn={soundOn} addNotification={addNotification} />}
      {mode === "test"       && <QuizMode key={set.id} set={set} setSets={setSets} addXP={addXP} earnBadge={earnBadge} setPerfectQuizCount={setPerfectQuizCount} setSessionsCompleted={setSessionsCompleted} sendToTutor={sendToTutor} onCardContextChange={onCardContextChange} col={col} isDark={isDark} T={T} soundOn={soundOn} addNotification={addNotification} />}
      {mode === "match"      && <MatchMode key={set.id} set={set} addXP={addXP} earnBadge={earnBadge} setSessionsCompleted={setSessionsCompleted} col={col} isDark={isDark} T={T} soundOn={soundOn} addNotification={addNotification} />}
      {mode === "learn"      && <LearnMode key={set.id} set={set} setSets={setSets} addXP={addXP} onCardContextChange={onCardContextChange} col={col} isDark={isDark} T={T} soundOn={soundOn} addNotification={addNotification} />}
    </div>
  );
}

function FlashcardMode({ set, setSets, addXP, earnBadge, sendToTutor, onCardContextChange, flipCardSignal, col, isDark, T, soundOn, addNotification }) {
  const [idx, setIdx] = useState(0);
  const [flipped, setFlipped] = useState(false);
  const [shuffled, setShuffled] = useState([...set.cards]);
  const [frontSide, setFrontSide] = useState("term"); // "term" | "def" — which side shows first (def/term cards only)
  const [sessionMarks, setSessionMarks] = useState({}); // cardId -> last confidence marked this session
  const [done, setDone] = useState(false);
  const [barPct, setBarPct] = useState(0); // animates in on the completion screen — see the effect below
  const [feedback, setFeedback] = useState(null); // { id, text, color } — the brief pop-up after marking a card
  const feedbackSeq = useRef(0);
  const card = shuffled[idx];
  const [hints, setHints] = useState([]);
  const [hintLoading, setHintLoading] = useState(false);
  const getHint = async () => {
    if (hintLoading || !card) return;
    setHintLoading(true);
    const h = await socraticHint(card.term, card.def, hints);
    if (h) setHints(prev => [...prev, h]);
    setHintLoading(false);
  };

  // Lets the Tutor see this exact card without being told — a plain "explain this" in the
  // panel already knows what's on screen.
  useEffect(() => {
    if (!card) return;
    onCardContextChange && onCardContextChange(`Flashcard — Term: "${card.term}" / Definition: "${card.def}"`);
    setHints([]);
  }, [card?.id]);

  // Guards mark() against being re-entered while its 180ms transition is still pending — without
  // this, spamming Next/a rating key queues several functional setIdx(i => i + 1) updates against
  // the same stale `idx` each thought was "not the last card yet", which can compound past
  // shuffled.length and leave `card` undefined (crashing the render below on card.type/card.term).
  const marking = useRef(false);
  const mark = (confidence, { skipped = false } = {}) => {
    if (marking.current) return;
    marking.current = true;
    setSets(prev => prev.map(s => s.id === set.id ? { ...s, cards: s.cards.map(c => c.id === card.id ? { ...c, ...scheduleReview(c, confidence) } : c) } : s));
    setSessionMarks(prev => ({ ...prev, [card.id]: confidence }));
    // A plain "Next"/ArrowRight skip counts as Got it for scheduling purposes, but earns less XP
    // than an actual rating — otherwise spamming Next with no real recall check is free infinite XP.
    addXP(skipped ? 1 : (confidence >= 2 ? 5 : 2));
    if (soundOn) playSound(confidence >= 2 ? "correct" : "click");
    // Brief "Know! / Almost! / Didn't know" pop-up confirming what was just recorded — a fresh
    // id each time so spamming Next restarts the animation instead of it looking stuck.
    feedbackSeq.current += 1;
    const fid = feedbackSeq.current;
    setFeedback({ id: fid, ...CARD_FEEDBACK[confidence] });
    setTimeout(() => setFeedback(f => (f && f.id === fid ? null : f)), 900);
    setFlipped(false);
    setTimeout(() => {
      if (idx + 1 >= shuffled.length) { setDone(true); if (soundOn) playSound("complete"); }
      else setIdx(i => i + 1);
      marking.current = false;
    }, 180);
  };

  // The 3D flip is a 600ms CSS transition (.flip-card's transform transition below) — toggling
  // `flipped` again before that finishes reverses the rotation mid-flight, which is what reads as
  // "glitching" when someone taps/spaces through cards fast. Ignore extra toggles until the
  // current flip has actually finished.
  const flipLock = useRef(false);
  const toggleFlip = () => {
    if (flipLock.current) return;
    flipLock.current = true;
    setFlipped(f => !f);
    if (soundOn) playSound("flip");
    setTimeout(() => { flipLock.current = false; }, 600);
  };

  // The Tutor can flip the current card on request ("flip it", "show me the answer") — it does
  // this by bumping a shared counter (flipCardSignal) that lives above this component, since the
  // chat panel and the card can be on screen at the same time. Compare against the value seen at
  // mount, not just "is it nonzero," so switching to a different set (a fresh mount) doesn't
  // replay an old flip request that already happened in a previous session.
  const seenFlipSignal = useRef(flipCardSignal);
  useEffect(() => {
    if (flipCardSignal !== seenFlipSignal.current) {
      seenFlipSignal.current = flipCardSignal;
      toggleFlip();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [flipCardSignal]);

  const restartAll = () => {
    setShuffled([...set.cards].sort(() => Math.random() - 0.5));
    setSessionMarks({}); setIdx(0); setFlipped(false); setDone(false);
    earnBadge("b17"); // Shuffler
  };
  const studyHardOnes = () => {
    const hardIds = new Set(Object.entries(sessionMarks).filter(([, c]) => c < 2).map(([id]) => id));
    const hardCards = set.cards.filter(c => hardIds.has(c.id)).sort(() => Math.random() - 0.5);
    if (!hardCards.length) { addNotification("Nothing marked as hard — nice work!"); return; }
    setShuffled(hardCards);
    setSessionMarks({}); setIdx(0); setFlipped(false); setDone(false);
  };

  const sessionMarksArr = Object.values(sessionMarks);
  const gotIt = sessionMarksArr.filter(c => c === 2).length;
  const almost = sessionMarksArr.filter(c => c === 1).length;
  const didntKnow = sessionMarksArr.filter(c => c === 0).length;
  const pct = Math.round((gotIt / (sessionMarksArr.length || 1)) * 100);

  // Animate the mastery bar filling in (and the checkmark popping) once the deck is actually
  // done — without this, the bar rendered already at its final width on mount, so there was
  // nothing to transition from and the "finished" moment had no motion at all.
  useEffect(() => {
    if (!done) { setBarPct(0); return; }
    setBarPct(0);
    const t = setTimeout(() => setBarPct(pct), 80);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [done]);

  // Keyboard control — a deck of cards begs to be flipped and rated without ever touching the
  // mouse. Space/Enter flips, arrows move, 1/2/3 rate a flipped card, S shuffles. Ignore keys
  // while typing in a field (there are none here today, but it keeps this safe if one is added).
  useEffect(() => {
    const onKey = (e) => {
      if (done) return;
      const tag = (e.target?.tagName || "").toLowerCase();
      if (tag === "input" || tag === "textarea" || e.target?.isContentEditable) return;
      if (e.key === " " || e.key === "Enter") { e.preventDefault(); toggleFlip(); }
      else if (e.key === "ArrowRight") { mark(2, { skipped: true }); }
      else if (e.key === "ArrowLeft") { setIdx(i => Math.max(0, i - 1)); setFlipped(false); }
      else if (e.key === "s" || e.key === "S") { setShuffled(arr => [...arr].sort(() => Math.random() - 0.5)); setIdx(0); setFlipped(false); }
      else if (flipped && (e.key === "1" || e.key === "2" || e.key === "3")) { mark(Number(e.key) - 1); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [flipped, done, idx, card, shuffled.length, soundOn]);

  if (done) {
    const hardCount = almost + didntKnow;
    const hardIds = new Set(Object.entries(sessionMarks).filter(([, c]) => c < 2).map(([id]) => id));
    const hardTerms = set.cards.filter(c => hardIds.has(c.id)).map(c => c.term);
    const stat = (label, value, color, bg, delay) => (
      <div className="rise" style={{ background: bg, borderRadius: 14, padding: 14, textAlign: "center", animationDelay: `${delay}ms` }}>
        <div style={{ fontWeight: 800, fontSize: 22, color }}>{value}</div>
        <div style={{ fontSize: 11, color: T.textMuted, marginTop: 2 }}>{label}</div>
      </div>
    );
    return (
      <div className="rise" style={{ textAlign: "center", padding: "16px 0" }}>
        <div style={{ width: 64, height: 64, borderRadius: "50%", margin: "0 auto 14px", display: "flex", alignItems: "center", justifyContent: "center", background: isDark ? col.primary + "22" : col.light, color: col.primary, animation: "checkPop 0.5s cubic-bezier(.34,1.56,.64,1) both" }}>
          <svg width="30" height="30" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M20 6L9 17l-5-5" /></svg>
        </div>
        <div style={{ fontSize: 20, fontWeight: 800, color: T.text, marginBottom: 4 }}>{praiseFor(pct)}</div>
        <div style={{ fontSize: 13, color: T.textMuted, marginBottom: 22 }}>You went through all {sessionMarksArr.length} card{sessionMarksArr.length === 1 ? "" : "s"} in &quot;{set.title}&quot;.</div>

        <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 10, marginBottom: 18 }}>
          {stat("Got it", gotIt, "#16a34a", isDark ? "#16a34a14" : "#f0fdf4", 80)}
          {stat("Almost", almost, "#ca8a04", isDark ? "#ca8a0414" : "#fefce8", 140)}
          {stat("Didn't know", didntKnow, "#ef4444", isDark ? "#ef444414" : "#fef2f2", 200)}
        </div>
        <div style={{ background: T.border, borderRadius: 8, height: 10, marginBottom: 24, overflow: "hidden" }}>
          <div style={{ width: `${barPct}%`, background: col.primary, height: 10, borderRadius: 8, transition: "width 0.7s cubic-bezier(.22,.61,.36,1)" }} />
        </div>

        {hardTerms.length > 0 && (
          <div style={{ textAlign: "left", background: T.surface2, borderRadius: 12, padding: 14, marginBottom: 18, maxWidth: 340, marginLeft: "auto", marginRight: "auto" }}>
            <div style={{ fontSize: 12, fontWeight: 700, color: T.text, marginBottom: 8 }}>What to work on</div>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
              {hardTerms.slice(0, 8).map((t, i) => <span key={t + i} style={{ fontSize: 12, padding: "4px 10px", borderRadius: 20, background: isDark ? "#ef444422" : "#fef2f2", color: "#ef4444", fontWeight: 600 }}><MathText>{t}</MathText></span>)}
              {hardTerms.length > 8 && <span style={{ fontSize: 12, color: T.textMuted, alignSelf: "center" }}>+{hardTerms.length - 8} more</span>}
            </div>
          </div>
        )}

        <div style={{ display: "flex", flexDirection: "column", gap: 8, maxWidth: 340, margin: "0 auto" }}>
          {hardCount > 0 && (
            <Btn col={col} onClick={studyHardOnes}>Study the {hardCount} hard one{hardCount === 1 ? "" : "s"}</Btn>
          )}
          <Btn col={col} variant="secondary" onClick={restartAll}>Redo the whole deck</Btn>
        </div>
      </div>
    );
  }

  // Definition-first only makes sense for plain term/definition cards, not true/false or quiz questions.
  const canSwap = card.type !== "tf" && card.type !== "q";
  const defFirst = canSwap && frontSide === "def";
  const frontLabel = defFirst ? "Definition" : (card.type === "tf" ? "True or False?" : card.type === "q" ? "Question" : "Term");
  const frontText = defFirst ? card.def : card.term;
  const backLabel = defFirst ? "Term" : (card.type === "tf" || card.type === "q" ? "Answer" : "Definition");
  const backText = defFirst ? card.term : card.def;

  return (
    <div>
      {/* Quick controls (keyboard shortcuts) + term/definition-first setting */}
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8, gap: 8 }}>
        <QuickControls T={T} items={[
          { keys: ["Space"], label: "Flip card" },
          { keys: ["←", "→"], label: "Previous / next" },
          { keys: ["1", "2", "3"], label: "Rate the card" },
          { keys: ["S"], label: "Shuffle" },
        ]} />
        <div style={{ display: "flex", background: T.surface2, borderRadius: 20, padding: 3, gap: 2 }}>
          <button onClick={() => setFrontSide("term")} style={{ padding: "4px 10px", borderRadius: 16, border: "none", cursor: "pointer", fontSize: 11, fontWeight: 700, background: frontSide === "term" ? col.primary : "transparent", color: frontSide === "term" ? "#fff" : T.textMuted }}>Term first</button>
          <button onClick={() => setFrontSide("def")} style={{ padding: "4px 10px", borderRadius: 16, border: "none", cursor: "pointer", fontSize: 11, fontWeight: 700, background: frontSide === "def" ? col.primary : "transparent", color: frontSide === "def" ? "#fff" : T.textMuted }}>Definition first</button>
        </div>
      </div>

      <div style={{ background: T.border, borderRadius: 6, height: 4, marginBottom: 16 }}>
        <div style={{ width: `${(idx / shuffled.length) * 100}%`, background: col.primary, height: 4, borderRadius: 6, transition: "width 0.3s" }} />
      </div>
      <div style={{ fontSize: 12, color: T.textMuted, textAlign: "center", marginBottom: 16 }}>{idx + 1} / {shuffled.length}</div>

      {/* True 3D flip */}
      <div className="flip-scene" style={{ marginBottom: 16, position: "relative" }}>
        {feedback && (
          <div key={feedback.id} style={{ position: "absolute", top: -8, left: "50%", transform: "translateX(-50%)", zIndex: 20, pointerEvents: "none", background: feedback.color, color: "#fff", fontWeight: 800, fontSize: 13, padding: "6px 16px", borderRadius: 20, boxShadow: `0 6px 18px ${feedback.color}55`, animation: "cardFeedback 0.9s ease forwards", whiteSpace: "nowrap" }}>
            {feedback.text}
          </div>
        )}
        <div className={`flip-card${flipped ? " is-flipped" : ""}`} onClick={toggleFlip}
          style={{ minHeight: card.image ? 380 : 240, cursor: "pointer" }}>
          {/* Front — prompt */}
          <div className="flip-face" style={{ background: T.surface, border: `1px solid ${T.border}`, borderRadius: 24, padding: "48px 32px", boxShadow: "var(--sh-lg)", borderTop: `4px solid ${set.color || col.primary}` }}>
            <div style={{ textAlign: "center" }}>
              <div style={{ fontSize: 10, color: card.type === "tf" ? "#d97706" : T.textMuted, marginBottom: 10, textTransform: "uppercase", letterSpacing: "0.12em", fontWeight: 700 }}>{frontLabel}</div>
              {card.image && <img src={card.image} alt="" style={{ maxWidth: "100%", maxHeight: 140, borderRadius: 12, display: "block", margin: "0 auto 14px", objectFit: "cover" }} />}
              <div style={{ fontSize: 24, fontWeight: 700, lineHeight: 1.4, color: T.text }}>{<MathText>{frontText}</MathText>}</div>
              <div style={{ fontSize: 12, color: T.textMuted, marginTop: 16 }}>Tap to flip</div>
            </div>
          </div>
          {/* Back — answer */}
          <div className="flip-face flip-back" style={{ background: isDark ? col.primary + "1f" : col.light, border: `1px solid ${T.border}`, borderRadius: 24, padding: "44px 32px", boxShadow: "var(--sh-lg)", borderTop: `4px solid ${col.primary}` }}>
            <div style={{ textAlign: "center" }}>
              <div style={{ fontSize: 10, color: col.primary, marginBottom: 10, textTransform: "uppercase", letterSpacing: "0.12em", fontWeight: 700 }}>{backLabel}</div>
              <div style={{ fontSize: card.type === "tf" && !defFirst ? 26 : 19, fontWeight: card.type === "tf" && !defFirst ? 800 : 600, lineHeight: 1.5, color: card.type === "tf" && !defFirst ? (/^\s*t/i.test(card.def) ? "#16a34a" : "#ef4444") : T.text }}>{<MathText>{backText}</MathText>}</div>
              {card.note && <div style={{ fontSize: 13, color: T.textMuted, marginTop: 12, lineHeight: 1.5 }}>{<MathText>{card.note}</MathText>}</div>}
            </div>
          </div>
        </div>
      </div>

      <div style={{ textAlign: "center", marginBottom: 12, display: "flex", gap: 16, justifyContent: "center", flexWrap: "wrap" }}>
        {!flipped && (
          <button onClick={getHint} disabled={hintLoading} style={{ background: "none", border: "none", cursor: hintLoading ? "default" : "pointer", color: col.primary, fontSize: 12, fontWeight: 600, display: "inline-flex", alignItems: "center", gap: 5, opacity: hintLoading ? 0.6 : 1 }}>
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M8 1.5a4 4 0 0 0-2.2 7.3c.4.3.7.8.7 1.3v.4h3v-.4c0-.5.3-1 .7-1.3A4 4 0 0 0 8 1.5z" /><path d="M6.5 13h3M7 14.5h2" /></svg>
            {hintLoading ? <>Thinking<Dots /></> : hints.length ? "Get another hint" : "Get a hint"}
          </button>
        )}
        <button onClick={() => sendToTutor && sendToTutor(`Flashcard —\nTerm: "${card.term}"\nDefinition: "${card.def}"`, "explain")} style={{ background: "none", border: "none", cursor: "pointer", color: col.primary, fontSize: 12, fontWeight: 600, display: "inline-flex", alignItems: "center", gap: 5 }}>
          <svg width="13" height="13" viewBox="0 0 18 19" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><circle cx="9" cy="6" r="4"/><path d="M2 17c0-3.3 3.1-6 7-6s7 2.7 7 6"/><path d="M9 10v2M7 12h4"/></svg>
          Ask Tutor about this
        </button>
      </div>

      {hints.length > 0 && !flipped && (
        <div style={{ background: isDark ? col.primary + "12" : col.light, border: `1px solid ${isDark ? col.primary + "33" : col.primary + "22"}`, borderRadius: 12, padding: "10px 14px", marginBottom: 12, display: "flex", flexDirection: "column", gap: 6 }}>
          {hints.map((h, i) => (
            <div key={i} style={{ fontSize: 12.5, color: T.text, lineHeight: 1.5 }}><span style={{ fontWeight: 700, color: col.primary }}>Hint {i + 1}: </span><MathText>{h}</MathText></div>
          ))}
        </div>
      )}

      {flipped && (
        <div style={{ display: "flex", gap: 8 }}>
          {[
            { label: "Didn't know", confidence: 0, bg: isDark ? "#ef444422" : "#fef2f2", color: "#ef4444" },
            { label: "Almost",      confidence: 1, bg: isDark ? "#ca8a0422" : "#fefce8", color: "#ca8a04" },
            { label: "Got it",      confidence: 2, bg: isDark ? "#16a34a22" : "#f0fdf4", color: "#16a34a" },
          ].map(opt => (
            <button key={opt.label} onClick={() => mark(opt.confidence)} style={{ flex: 1, padding: 14, background: opt.bg, color: opt.color, border: "none", borderRadius: 14, cursor: "pointer", fontWeight: 700, fontSize: 13, boxShadow: "var(--sh-sm)" }}>{opt.label}</button>
          ))}
        </div>
      )}

      <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
        <button onClick={() => { setIdx(i => Math.max(0, i - 1)); setFlipped(false); }} style={{ flex: 1, padding: 11, background: T.surface2, border: "none", borderRadius: 10, cursor: "pointer", color: T.text, fontSize: 13, fontWeight: 600, boxShadow: "var(--sh-sm)" }}>Prev</button>
        <button onClick={() => { setShuffled(arr => [...arr].sort(() => Math.random() - 0.5)); setIdx(0); setFlipped(false); addNotification("Cards shuffled!"); }} style={{ flex: 1, padding: 11, background: T.surface2, border: "none", borderRadius: 10, cursor: "pointer", color: T.text, fontSize: 13, fontWeight: 600, boxShadow: "var(--sh-sm)" }}>Shuffle</button>
        <button onClick={() => mark(2, { skipped: true })} style={{ flex: 1, padding: 11, background: T.surface2, border: "none", borderRadius: 10, cursor: "pointer", color: T.text, fontSize: 13, fontWeight: 600, boxShadow: "var(--sh-sm)" }}>Next</button>
      </div>
    </div>
  );
}

function QuizMode({ set, setSets, addXP, earnBadge, setPerfectQuizCount, setSessionsCompleted, sendToTutor, onCardContextChange, col, isDark, T, soundOn, addNotification }) {
  const tfVal = (s) => /^\s*t(rue)?\b/i.test(String(s || "")) ? "True" : "False";

  // Fallback distractors: other cards' answers from this set (used if AI is unavailable).
  const localWrong = (card) => {
    const pool = set.cards.filter(c => c.id !== card.id && c.type !== "tf");
    return pool.sort(() => Math.random() - 0.5).slice(0, 3).map(c => c.def);
  };

  // Build the question list, using AI-written wrong answers where we have them.
  const assemble = (wrongMap, cards) => {
    const qs = cards.map(card => {
      if (card.type === "tf") {
        return { card, kind: "tf", opts: ["True", "False"], answer: tfVal(card.def), prompt: "True or False:" };
      }
      const correct = String(card.def).trim();
      let wrong = ((wrongMap && wrongMap[card.term]) || [])
        .map(w => String(w).trim())
        .filter(w => w && w.toLowerCase() !== correct.toLowerCase());
      if (wrong.length < 3) wrong = [...wrong, ...localWrong(card)];
      const opts = [...new Set([...wrong.slice(0, 3), card.def])].sort(() => Math.random() - 0.5);
      return { card, kind: "mcq", opts, answer: card.def, prompt: card.type === "q" ? "Answer:" : "What is the definition of:" };
    });
    // Adaptive: shuffle, then bring the cards you're still learning (low confidence) to the front.
    return qs.sort(() => Math.random() - 0.5).sort((a, b) => (a.card.confidence || 0) - (b.card.confidence || 0));
  };

  // Ask how many questions and which types before generating anything — cheaper than building
  // a quiz the student then has to throw away, and it's the natural place to fix "changing the
  // question count only changed the deck, not the test" for good: the test is always built AFTER
  // the student confirms a count, from whatever the set looks like right now.
  const hasTF = set.cards.some(c => c.type === "tf");
  const [settingsDone, setSettingsDone] = useState(false);
  const [includeMCQ, setIncludeMCQ] = useState(true);
  const [includeTF, setIncludeTF] = useState(hasTF);
  const eligibleCards = set.cards.filter(c => c.type === "tf" ? includeTF : includeMCQ);
  const [qCount, setQCount] = useState(set.cards.length);
  useEffect(() => {
    if (eligibleCards.length && qCount > eligibleCards.length) setQCount(eligibleCards.length);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [eligibleCards.length]);

  const [questions, setQuestions] = useState(null); // null while the quiz is being written
  // Shared by the settings-screen "Start Test" and the results-screen "study just these" —
  // either way, once you know exactly which cards to test on, the build is identical.
  const beginTest = async (pool) => {
    setQuestions(null);
    const mcq = pool.filter(c => c.type !== "tf");
    let wrongMap = null;
    // Even a single multiple-choice term needs distractors — with only one card there are no
    // other answers in the set to borrow, so without this the question would render as just the
    // one correct choice. Ask the AI for 3 wrong answers whenever there's at least one MCQ term.
    if (mcq.length >= 1) {
      try {
        const listing = mcq.slice(0, 20).map(c => `TERM: ${c.term}\nCORRECT ANSWER: ${c.def}`).join("\n\n");
        const raw = await callAI(
          'You write challenging multiple-choice distractors for a student quiz. For each item, write exactly 3 WRONG answers that are genuinely tricky: same topic, same style and similar length as the correct answer, using commonly-confused concepts, near-misses, and plausible-sounding errors — but each one must be unambiguously incorrect. Never restate, paraphrase, or partially include the correct answer. Return ONLY a JSON array like [{"term":"...","wrong":["...","...","..."]}] with one entry per item, no other text.',
          listing, 2400
        );
        const arr = parseAiJson(raw);
        wrongMap = {};
        (arr || []).forEach(o => { if (o && o.term && Array.isArray(o.wrong)) wrongMap[o.term] = o.wrong; });
      } catch (e) { wrongMap = null; } // AI unavailable — fall back to same-set answers silently
    }
    setQuestions(assemble(wrongMap, pool));
  };
  const startTest = async () => {
    if (!eligibleCards.length) return;
    setSettingsDone(true);
    const pool = [...eligibleCards].sort(() => Math.random() - 0.5).sort((a, b) => (a.confidence || 0) - (b.confidence || 0)).slice(0, qCount);
    await beginTest(pool);
  };
  // Jump straight into a fresh mini-test on exactly these cards — no settings screen, since
  // clicking a specific missed term (or "study the missed ones") already says exactly what to
  // study. Used both by the individual term pills and the aggregate button on the results screen.
  const retryCards = (cards) => {
    if (!cards.length) return;
    setQi(0); setSelected(null); setScore(0); setDone(false); setExplanation(""); setExplaining(false); setMissed([]);
    beginTest(cards);
  };

  const [qi, setQi] = useState(0);
  const [selected, setSelected] = useState(null);
  const [score, setScore] = useState(0);
  const [done, setDone] = useState(false);
  const [explaining, setExplaining] = useState(false);
  const [explanation, setExplanation] = useState("");
  const [missed, setMissed] = useState([]); // card ids gotten wrong this session, for the results screen
  const [hints, setHints] = useState([]);
  const [hintLoading, setHintLoading] = useState(false);

  const q = questions ? questions[qi] : null;
  const getHint = async () => {
    if (hintLoading || !q) return;
    setHintLoading(true);
    const h = await socraticHint(`${q.prompt} ${q.card.term}`, q.answer, hints);
    if (h) setHints(prev => [...prev, h]);
    setHintLoading(false);
  };

  // Lets the Tutor see this exact question without being told — a plain "explain this" in the
  // panel already knows what's on screen.
  useEffect(() => {
    if (!q) return;
    onCardContextChange && onCardContextChange(`Quiz question — ${q.prompt} "${q.card.term}"`);
    setHints([]);
  }, [q?.card?.id]);

  // Adaptive tracking: strengthen cards you get right, reset the ones you miss so they come back sooner.
  const updateConfidence = (card, correct) => {
    if (!setSets) return;
    // Match by card id across every set, so mixed sessions (like Quick 5) update the real cards too.
    setSets(prev => prev.map(s => ({ ...s, cards: s.cards.map(c => {
      if (c.id !== card.id) return c;
      const nextConfidence = correct ? Math.min(2, (c.confidence || 0) + 1) : 0;
      return { ...c, ...scheduleReview(c, nextConfidence) };
    }) })));
  };

  const explainWhy = async () => {
    if (explaining || explanation) return;
    setExplaining(true);
    try {
      const text = await callAI(
        "You are a supportive tutor. In 2-3 short sentences, explain clearly WHY the student's answer is wrong and why the correct answer is right. Be specific and encouraging. Plain text with real math symbols, no markdown.",
        `Question: ${q.card.term}\nStudent's answer: ${selected}\nCorrect answer: ${q.answer}${q.card.note ? `\nContext: ${q.card.note}` : ""}`,
        300
      );
      setExplanation(cleanTutor(text) || "");
    } catch { setExplanation("Couldn't load an explanation right now — check your connection."); }
    setExplaining(false);
  };

  // Move to the next question (or finish). bonus = 1 when arriving from a just-correct answer.
  const goNext = (bonus) => {
    if (qi + 1 >= questions.length) {
      setDone(true);
      const finalScore = score + bonus;
      if (soundOn) playSound("complete");
      setSessionsCompleted(n => n + 1);
      if (finalScore === questions.length) { earnBadge("b3"); setPerfectQuizCount(n => n + 1); }
      if (finalScore / questions.length >= 0.9) earnBadge("b22");
    } else { setQi(i => i + 1); setSelected(null); setExplanation(""); setExplaining(false); }
  };

  const choose = (opt) => {
    if (selected) return;
    setSelected(opt);
    const correct = opt === q.answer;
    updateConfidence(q.card, correct);
    if (correct) {
      setScore(s => s + 1); if (soundOn) playSound("correct"); addXP(10); if (q.kind === "tf") earnBadge("b21");
      setTimeout(() => goNext(1), 900);
    } else {
      // Wrong: no auto-advance. Read the answer, ask for an explanation, move on when ready.
      setMissed(m => [...m, q.card.id]);
      if (soundOn) playSound("wrong");
    }
  };

  // Keyboard control — number keys pick an answer (1 = first option … up to how many there are),
  // and once you've missed one, Enter moves on. Correct answers already auto-advance. Ignore keys
  // while a field is focused (the "explain why" reasoning box) so typing there isn't hijacked.
  useEffect(() => {
    const onKey = (e) => {
      if (!questions || done || !q) return;
      const tag = (e.target?.tagName || "").toLowerCase();
      if (tag === "input" || tag === "textarea" || e.target?.isContentEditable) return;
      if (!selected && /^[1-9]$/.test(e.key)) {
        const i = Number(e.key) - 1;
        if (i < q.opts.length) { e.preventDefault(); choose(q.opts[i]); }
      } else if (selected && selected !== q.answer && e.key === "Enter") {
        e.preventDefault(); goNext(0);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [questions, done, q, selected]);

  if (!settingsDone) return (
    <div style={{ textAlign: "center", padding: 32, background: T.surface, borderRadius: 20, border: `1px solid ${T.border}` }}>
      <div style={{ fontSize: 18, fontWeight: 800, color: T.text, marginBottom: 4 }}>Test settings</div>
      <div style={{ fontSize: 12, color: T.textMuted, marginBottom: 24 }}>Tune this test before you start.</div>
      <div style={{ textAlign: "left", maxWidth: 320, margin: "0 auto" }}>
        <div style={{ fontSize: 12, fontWeight: 700, color: T.text, marginBottom: 6 }}>Number of questions</div>
        <input
          type="number" min={1} max={Math.max(1, eligibleCards.length)} value={qCount}
          onChange={e => setQCount(Math.max(1, Math.min(eligibleCards.length || 1, Number(e.target.value) || 1)))}
          style={{ width: "100%", padding: 10, borderRadius: 10, border: `1px solid ${T.border}`, fontSize: 14, marginBottom: 6, background: T.inputBg, color: T.inputColor }}
        />
        <div style={{ fontSize: 11, color: T.textMuted, marginBottom: 20 }}>Up to {eligibleCards.length} available with the question types below.</div>

        <div style={{ fontSize: 12, fontWeight: 700, color: T.text, marginBottom: 8 }}>Question types</div>
        <div style={{ display: "flex", flexDirection: "column", gap: 8, marginBottom: 24 }}>
          <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13, color: T.text, cursor: "pointer" }}>
            <input type="checkbox" checked={includeMCQ} onChange={e => setIncludeMCQ(e.target.checked)} /> Multiple choice
          </label>
          {hasTF && (
            <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13, color: T.text, cursor: "pointer" }}>
              <input type="checkbox" checked={includeTF} onChange={e => setIncludeTF(e.target.checked)} /> True / False
            </label>
          )}
        </div>
      </div>
      <Btn col={col} onClick={startTest} style={{ padding: "12px 32px" }} disabled={!eligibleCards.length}>Start Test</Btn>
      {!eligibleCards.length && <div style={{ fontSize: 12, color: "#ef4444", marginTop: 10 }}>Pick at least one question type.</div>}
    </div>
  );

  if (!questions) return (
    <div style={{ textAlign: "center", padding: 40, background: T.surface, borderRadius: 20, border: `1px solid ${T.border}` }}>
      <div style={{ fontSize: 16, fontWeight: 800, color: T.text, marginBottom: 8 }}>Writing your quiz…</div>
      <div style={{ fontSize: 12, color: T.textMuted, marginBottom: 16 }}>Coming up with tricky answer choices.</div>
      <div style={{ display: "flex", gap: 5, justifyContent: "center" }}>
        {[0, 1, 2].map(d => <span key={d} style={{ width: 7, height: 7, borderRadius: "50%", background: col.primary, animation: `bounceDot 1.2s ${d * 0.16}s infinite ease-in-out` }} />)}
      </div>
    </div>
  );

  if (done) {
    const missedCards = [...new Set(missed)].map(id => set.cards.find(c => c.id === id)).filter(Boolean);
    return (
      <div style={{ textAlign: "center", padding: 40, background: T.surface, borderRadius: 20, border: `1px solid ${T.border}` }}>
        <div style={{ fontSize: 24, fontWeight: 800, color: T.text }}>{score}/{questions.length}</div>
        <div style={{ fontSize: 17, fontWeight: 700, color: col.primary, marginTop: 8 }}>{praiseFor(Math.round((score / questions.length) * 100))}</div>
        <div style={{ color: T.textMuted, marginTop: 6 }}>{score === questions.length ? "Every question, right on the first try." : "Missed ones will come back sooner next time."}</div>
        {missedCards.length > 0 && (
          <div style={{ textAlign: "left", background: T.surface2, borderRadius: 12, padding: 14, marginTop: 20, maxWidth: 340, marginLeft: "auto", marginRight: "auto" }}>
            <div style={{ fontSize: 12, fontWeight: 700, color: T.text, marginBottom: 8 }}>What to work on — tap one to drill it</div>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
              {missedCards.slice(0, 8).map(c => (
                <button key={c.id} onClick={() => retryCards([c])} style={{ fontSize: 12, padding: "4px 10px", borderRadius: 20, background: isDark ? "#ef444422" : "#fef2f2", color: "#ef4444", fontWeight: 600, border: "none", cursor: "pointer" }}>{<MathText>{c.term}</MathText>}</button>
              ))}
              {missedCards.length > 8 && <span style={{ fontSize: 12, color: T.textMuted, alignSelf: "center" }}>+{missedCards.length - 8} more</span>}
            </div>
          </div>
        )}
        <div style={{ display: "flex", flexDirection: "column", gap: 8, maxWidth: 340, margin: "20px auto 0" }}>
          {missedCards.length > 1 && (
            <Btn col={col} onClick={() => retryCards(missedCards)}>Do the hard ones ({missedCards.length})</Btn>
          )}
          <Btn col={col} variant={missedCards.length > 1 ? "secondary" : undefined} onClick={() => { setQi(0); setSelected(null); setScore(0); setDone(false); setExplanation(""); setExplaining(false); setMissed([]); }}>Try Again</Btn>
        </div>
      </div>
    );
  }

  const isTF = q.kind === "tf";
  const isWrong = selected && selected !== q.answer;
  return (
    <div>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8, gap: 8 }}>
        <QuickControls T={T} items={[
          { keys: [`1–${q.opts.length}`], label: "Pick an answer" },
          { keys: ["Enter"], label: "Next after a miss" },
        ]} />
        <div style={{ fontSize: 12, color: T.textMuted }}>{qi + 1} / {questions.length} — Score: {score}</div>
      </div>
      <div style={{ background: T.surface, borderRadius: 16, padding: 22, border: `1px solid ${T.border}`, marginBottom: 14 }}>
        <div style={{ fontSize: 11, color: isTF ? "#d97706" : T.textMuted, marginBottom: 6, fontWeight: isTF ? 700 : 400, textTransform: isTF ? "uppercase" : "none", letterSpacing: isTF ? "0.06em" : "0" }}>{q.prompt}</div>
        <div style={{ fontSize: 20, fontWeight: 700, color: T.text }}>{<MathText>{q.card.term}</MathText>}</div>
      </div>
      <div style={{ textAlign: "center", marginBottom: 12, display: "flex", gap: 16, justifyContent: "center", flexWrap: "wrap" }}>
        {!selected && (
          <button onClick={getHint} disabled={hintLoading} style={{ background: "none", border: "none", cursor: hintLoading ? "default" : "pointer", color: col.primary, fontSize: 12, fontWeight: 600, display: "inline-flex", alignItems: "center", gap: 5, opacity: hintLoading ? 0.6 : 1 }}>
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M8 1.5a4 4 0 0 0-2.2 7.3c.4.3.7.8.7 1.3v.4h3v-.4c0-.5.3-1 .7-1.3A4 4 0 0 0 8 1.5z" /><path d="M6.5 13h3M7 14.5h2" /></svg>
            {hintLoading ? <>Thinking<Dots /></> : hints.length ? "Get another hint" : "Get a hint"}
          </button>
        )}
        <button onClick={() => sendToTutor && sendToTutor(`Quiz question —\n${q.prompt} "${q.card.term}"`, "explain")} style={{ background: "none", border: "none", cursor: "pointer", color: col.primary, fontSize: 12, fontWeight: 600, display: "inline-flex", alignItems: "center", gap: 5 }}>
          <svg width="13" height="13" viewBox="0 0 18 19" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><circle cx="9" cy="6" r="4"/><path d="M2 17c0-3.3 3.1-6 7-6s7 2.7 7 6"/><path d="M9 10v2M7 12h4"/></svg>
          Ask Tutor about this
        </button>
      </div>
      {hints.length > 0 && !selected && (
        <div style={{ background: isDark ? col.primary + "12" : col.light, border: `1px solid ${isDark ? col.primary + "33" : col.primary + "22"}`, borderRadius: 12, padding: "10px 14px", marginBottom: 12, display: "flex", flexDirection: "column", gap: 6 }}>
          {hints.map((h, i) => (
            <div key={i} style={{ fontSize: 12.5, color: T.text, lineHeight: 1.5 }}><span style={{ fontWeight: 700, color: col.primary }}>Hint {i + 1}: </span><MathText>{h}</MathText></div>
          ))}
        </div>
      )}
      <div style={{ display: "flex", flexDirection: isTF ? "row" : "column", gap: 12 }}>
        {q.opts.map((opt, i) => {
          let bg = T.surface, border = T.border, color = T.text;
          if (selected) {
            if (opt === q.answer) { bg = isDark ? "#16a34a22" : "#f0fdf4"; border = "#16a34a"; color = "#16a34a"; }
            else if (opt === selected) { bg = isDark ? "#ef444422" : "#fef2f2"; border = "#ef4444"; color = "#ef4444"; }
          }
          return (
            <button key={i} onClick={() => choose(opt)} style={{ flex: isTF ? 1 : "none", minHeight: 48, padding: isTF ? "18px 16px" : "14px 16px", background: bg, border: `2px solid ${border}`, borderRadius: 12, cursor: "pointer", textAlign: isTF ? "center" : "left", fontSize: isTF ? 18 : 16, lineHeight: 1.5, fontWeight: isTF || (selected && opt === q.answer) ? 700 : 400, color, transition: "all 0.15s" }}>
              {isTF ? opt : <>{String.fromCharCode(65 + i)}. <MathText>{opt}</MathText></>}
            </button>
          );
        })}
      </div>
      {selected && q.card.note && (
        <div style={{ marginTop: 12, background: isDark ? col.primary + "14" : col.light, borderRadius: 10, padding: "10px 14px", fontSize: 12, color: T.text }}>
          <strong style={{ color: col.primary }}>Why:</strong> <MathText>{q.card.note}</MathText>
        </div>
      )}
      {isWrong && (
        <div style={{ marginTop: 10 }}>
          {!explanation && !explaining && (
            <button onClick={explainWhy} style={{ padding: "10px 16px", background: isDark ? col.primary + "22" : col.light, color: col.primary, border: "none", borderRadius: 10, cursor: "pointer", fontSize: 13, fontWeight: 700 }}>Explain why I got this wrong</button>
          )}
          {explaining && <div style={{ fontSize: 12, color: T.textMuted, display: "flex", gap: 5, alignItems: "center" }}>Thinking{[0, 1, 2].map(d => <span key={d} style={{ width: 5, height: 5, borderRadius: "50%", background: col.primary, display: "inline-block", animation: `bounceDot 1.2s ${d * 0.16}s infinite ease-in-out` }} />)}</div>}
          {explanation && (
            <div style={{ background: isDark ? "#ef444414" : "#fef2f2", borderRadius: 10, padding: "10px 14px", fontSize: 13, lineHeight: 1.6, color: T.text, whiteSpace: "pre-wrap" }}>{explanation}</div>
          )}
          <Btn col={col} onClick={() => goNext(0)} style={{ width: "100%", marginTop: 12 }}>{qi + 1 >= questions.length ? "Finish" : "Next question"}</Btn>
        </div>
      )}
    </div>
  );
}

function MatchMode({ set, addXP, earnBadge, setSessionsCompleted, col, isDark, T, soundOn, addNotification }) {
  const cards = set.cards.slice(0, 6);
  // `round` bumps on "Play again" so the board reshuffles into a fresh layout each time —
  // useMemo keeps the pairs stable within a round (a plain render mustn't re-randomize them).
  const [round, setRound] = useState(0);
  const pairs = useMemo(() => ({
    terms: cards.map((c, i) => ({ id: "t" + i, text: c.term, pairId: i, type: "term" })),
    defs: cards.map((c, i) => ({ id: "d" + i, text: c.def.substring(0, 55), pairId: i, type: "def" })).sort(() => Math.random() - 0.5),
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [round]);
  const [selected, setSelected] = useState(null);
  const [matched, setMatched] = useState([]);
  const [mistakes, setMistakes] = useState(0);
  const [elapsed, setElapsed] = useState(0);
  const [running, setRunning] = useState(true);
  const [done, setDone] = useState(false);
  const playAgain = () => { setMatched([]); setSelected(null); setMistakes(0); setElapsed(0); setDone(false); setRunning(true); setRound(r => r + 1); };

  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => setElapsed(s => s + 1), 1000);
    return () => clearInterval(t);
  }, [running]);

  const select = (item) => {
    if (matched.includes(item.pairId)) return;
    if (!selected) { setSelected(item); return; }
    if (selected.id === item.id) { setSelected(null); return; }
    if (selected.pairId === item.pairId && selected.type !== item.type) {
      const nm = [...matched, item.pairId];
      setMatched(nm); setSelected(null); addXP(15); if (soundOn) playSound("correct");
      if (nm.length === cards.length) { setRunning(false); setDone(true); setSessionsCompleted(n => n + 1); if (elapsed < 20) earnBadge("b6"); addNotification(`Match complete in ${elapsed}s!`); }
    } else { if (soundOn) playSound("wrong"); setSelected(null); setMistakes(m => m + 1); }
  };

  const itemStyle = (item) => {
    const isMatched = matched.includes(item.pairId);
    const isSel = selected?.id === item.id;
    return {
      padding: "9px 11px", borderRadius: 10, cursor: "pointer", fontSize: 12, lineHeight: 1.4,
      background: isMatched ? (isDark ? "#16a34a22" : "#f0fdf4") : isSel ? (isDark ? col.primary + "33" : col.light) : T.surface,
      border: `2px solid ${isMatched ? "#16a34a" : isSel ? col.primary : T.border}`,
      color: isMatched ? "#16a34a" : isSel ? col.primary : T.text,
      transition: "all 0.15s", opacity: isMatched ? 0.6 : 1,
    };
  };

  if (done) {
    const perfect = mistakes === 0;
    const stat = (label, value, color, bg, delay) => (
      <div className="rise" style={{ background: bg, borderRadius: 14, padding: 14, textAlign: "center", animationDelay: `${delay}ms` }}>
        <div style={{ fontWeight: 800, fontSize: 22, color }}>{value}</div>
        <div style={{ fontSize: 11, color: T.textMuted, marginTop: 2 }}>{label}</div>
      </div>
    );
    return (
      <div className="rise" style={{ textAlign: "center", padding: "16px 0" }}>
        <div style={{ width: 64, height: 64, borderRadius: "50%", margin: "0 auto 14px", display: "flex", alignItems: "center", justifyContent: "center", background: isDark ? col.primary + "22" : col.light, color: col.primary, animation: "checkPop 0.5s cubic-bezier(.34,1.56,.64,1) both" }}>
          <svg width="30" height="30" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M20 6L9 17l-5-5" /></svg>
        </div>
        <div style={{ fontSize: 20, fontWeight: 800, color: T.text, marginBottom: 4 }}>Matched all {cards.length}!</div>
        <div style={{ fontSize: 13, color: T.textMuted, marginBottom: 20 }}>{perfect ? "Not a single wrong tap — clean run." : "Nice work — you'll be quicker next time."}</div>
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10, maxWidth: 300, margin: "0 auto 18px" }}>
          {stat("Time", `${elapsed}s`, col.primary, isDark ? col.primary + "14" : col.light, 80)}
          {stat("Wrong taps", mistakes, perfect ? "#16a34a" : "#ca8a04", perfect ? (isDark ? "#16a34a14" : "#f0fdf4") : (isDark ? "#ca8a0414" : "#fefce8"), 140)}
        </div>
        {elapsed < 20 && <div style={{ fontSize: 12, color: "#16a34a", fontWeight: 600, marginBottom: 16 }}>⚡ Speed Demon badge unlocked!</div>}
        <div style={{ maxWidth: 300, margin: "0 auto" }}>
          <Btn col={col} onClick={playAgain} style={{ width: "100%" }}>Play again</Btn>
        </div>
      </div>
    );
  }

  return (
    <div>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12, fontSize: 13, color: T.textMuted, gap: 8 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <QuickControls T={T} title="How to play" items={[
            { label: "Click a term, then its matching definition." },
            { label: "Clear the board as fast as you can." },
          ]} />
          <span>Matched {matched.length}/{cards.length}</span>
        </div>
        <span>{elapsed}s</span>
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
        <div style={{ display: "flex", flexDirection: "column", gap: 7 }}>
          <div style={{ fontSize: 10, color: T.textMuted, fontWeight: 700, textTransform: "uppercase", letterSpacing: "0.08em", marginBottom: 2 }}>Terms</div>
          {pairs.terms.map(item => <div key={item.id} onClick={() => select(item)} style={itemStyle(item)}>{item.text}</div>)}
        </div>
        <div style={{ display: "flex", flexDirection: "column", gap: 7 }}>
          <div style={{ fontSize: 10, color: T.textMuted, fontWeight: 700, textTransform: "uppercase", letterSpacing: "0.08em", marginBottom: 2 }}>Definitions</div>
          {pairs.defs.map(item => <div key={item.id} onClick={() => select(item)} style={itemStyle(item)}>{item.text}</div>)}
        </div>
      </div>
    </div>
  );
}

function LearnMode({ set, setSets, addXP, onCardContextChange, col, isDark, T, soundOn, addNotification }) {
  const STOP = new Set("the a an and or of to in on for with that this these those is are was were be as by from at it its into their than then them they which who whose whom your you our can may will more most such very also using used use over under between within about across each both any all some many few".split(" "));
  const buildQuestion = (card, idx) => {
    const def = card.def || "";
    // Every other question is a fill-in-the-blank drawn from the definition; the rest are short-answer recall.
    if (idx % 2 === 1 && card.type !== "tf") {
      const words = def.split(/\s+/);
      const cands = words.map((w, i) => ({ i, clean: w.replace(/[^A-Za-z-]/g, "") })).filter(o => o.clean.length >= 4 && !STOP.has(o.clean.toLowerCase()));
      if (cands.length) {
        const pick = cands[Math.floor(cands.length / 2)];
        const prompt = words.map((w, i) => i === pick.i ? w.replace(pick.clean, "______") : w).join(" ");
        return { card, kind: "blank", prompt, answer: pick.clean, hint: card.term, label: "Fill in the blank" };
      }
    }
    return { card, kind: "recall", prompt: card.term, answer: def, label: card.type === "q" ? "Answer the question" : "Define this in your own words" };
  };
  const [questions] = useState(() => {
    const weak = set.cards.filter(c => (c.confidence || 0) < 2);
    const pool = (weak.length ? weak : set.cards).slice();
    pool.sort(() => Math.random() - 0.5).sort((a, b) => (a.confidence || 0) - (b.confidence || 0)); // weak first
    return pool.map((card, idx) => buildQuestion(card, idx));
  });
  const [qi, setQi] = useState(0);
  const [input, setInput] = useState("");
  const [reasoning, setReasoning] = useState("");
  const [checking, setChecking] = useState(false);
  const [explaining, setExplaining] = useState(false);
  const [result, setResult] = useState(null); // { verdict, feedback }
  const [extraFeedback, setExtraFeedback] = useState("");
  const [sessionResults, setSessionResults] = useState([]); // { term, verdict } per question, for the results screen

  const [hints, setHints] = useState([]);
  const [hintLoading, setHintLoading] = useState(false);
  const resetQuestion = () => { setInput(""); setReasoning(""); setResult(null); setExtraFeedback(""); };

  // `q` is undefined once the session is finished (qi past the end) or when there's nothing to
  // study. Compute it and run the tutor-context effect BEFORE any early return, so the hook is
  // called on every render — a hook placed after the completion return would make React render
  // fewer hooks on the results screen than on the last question and crash the whole page.
  const q = questions[qi];
  const getHint = async () => {
    if (hintLoading || !q) return;
    setHintLoading(true);
    const h = await socraticHint(q.prompt, q.answer, hints);
    if (h) setHints(prev => [...prev, h]);
    setHintLoading(false);
  };
  useEffect(() => {
    if (!q) return;
    // Lets the Tutor see this exact term without being told — a plain "explain this" in the
    // panel already knows what's on screen.
    onCardContextChange && onCardContextChange(`Learn mode — Term: "${q.card.term}" / Definition: "${q.card.def}"`);
    setHints([]);
  }, [q?.card?.id]);

  if (!questions.length) return (
    <div style={{ textAlign: "center", padding: 40, background: T.surface, borderRadius: 20, border: `1px solid ${T.border}` }}>
      <div style={{ fontSize: 20, fontWeight: 800, color: T.text }}>Nothing to study here yet.</div>
    </div>
  );
  if (qi >= questions.length) {
    const numCorrect = sessionResults.filter(r => r.verdict === "correct").length;
    const numClose = sessionResults.filter(r => r.verdict === "close").length;
    const numMissed = sessionResults.filter(r => r.verdict === "incorrect").length;
    const pct = Math.round((numCorrect / (sessionResults.length || 1)) * 100);
    const toWorkOn = [...new Set(sessionResults.filter(r => r.verdict !== "correct").map(r => r.term))];
    const stat = (label, value, color, bg) => (
      <div style={{ background: bg, borderRadius: 14, padding: 14, textAlign: "center" }}>
        <div style={{ fontWeight: 800, fontSize: 22, color }}>{value}</div>
        <div style={{ fontSize: 11, color: T.textMuted, marginTop: 2 }}>{label}</div>
      </div>
    );
    return (
      <div style={{ textAlign: "center", padding: 40, background: T.surface, borderRadius: 20, border: `1px solid ${T.border}` }}>
        <div style={{ fontSize: 22, fontWeight: 800, color: T.text }}>{praiseFor(pct)}</div>
        <div style={{ color: T.textMuted, marginTop: 6 }}>You got {numCorrect} of {sessionResults.length} right — the ones you missed will come back sooner next time.</div>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 10, margin: "18px 0" }}>
          {stat("Correct", numCorrect, "#16a34a", isDark ? "#16a34a14" : "#f0fdf4")}
          {stat("Close", numClose, "#ca8a04", isDark ? "#ca8a0414" : "#fefce8")}
          {stat("Missed", numMissed, "#ef4444", isDark ? "#ef444414" : "#fef2f2")}
        </div>
        {toWorkOn.length > 0 && (
          <div style={{ textAlign: "left", background: T.surface2, borderRadius: 12, padding: 14, marginBottom: 4 }}>
            <div style={{ fontSize: 12, fontWeight: 700, color: T.text, marginBottom: 8 }}>What to work on</div>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
              {toWorkOn.slice(0, 8).map((t, i) => <span key={t + i} style={{ fontSize: 12, padding: "4px 10px", borderRadius: 20, background: isDark ? "#ef444422" : "#fef2f2", color: "#ef4444", fontWeight: 600 }}><MathText>{t}</MathText></span>)}
              {toWorkOn.length > 8 && <span style={{ fontSize: 12, color: T.textMuted, alignSelf: "center" }}>+{toWorkOn.length - 8} more</span>}
            </div>
          </div>
        )}
        <Btn col={col} onClick={() => { setQi(0); resetQuestion(); setSessionResults([]); }} style={{ marginTop: 20 }}>Go again</Btn>
      </div>
    );
  }

  const applyResult = (verdict, feedback) => {
    setResult({ verdict, feedback });
    setSessionResults(prev => [...prev, { term: q.card.term, verdict }]);
    const up = verdict === "correct" ? 1 : verdict === "close" ? 0 : -99;
    setSets(prev => prev.map(s => s.id === set.id ? { ...s, cards: s.cards.map(c => {
      if (c.id !== q.card.id) return c;
      const nextConfidence = verdict === "incorrect" ? 0 : Math.min(2, (c.confidence || 0) + (up > 0 ? 1 : 0));
      return { ...c, ...scheduleReview(c, nextConfidence) };
    }) } : s));
    if (verdict === "correct") { addXP(8); if (soundOn) playSound("correct"); }
    else if (soundOn) playSound(verdict === "close" ? "click" : "wrong");
  };

  const check = async () => {
    const ans = input.trim();
    if (!ans || checking) return;
    setChecking(true);
    try {
      const raw = await callAI(
        "You grade a student's study answer fairly, accepting paraphrases, synonyms, and minor typos. Respond with ONLY a JSON object: {\"verdict\":\"correct\"|\"close\"|\"incorrect\",\"feedback\":\"one to two encouraging sentences that explain why\"}. Use \"close\" for mostly-right-but-incomplete answers.",
        `Question: ${q.prompt}\nExpected answer: ${q.answer}\nStudent's answer: ${ans}`,
        200
      );
      const parsed = parseAiJson(raw);
      const v = ["correct", "close", "incorrect"].includes(parsed.verdict) ? parsed.verdict : "close";
      applyResult(v, cleanTutor(parsed.feedback || ""));
    } catch {
      // Fallback: lenient keyword match if the grader is unavailable
      const a = ans.toLowerCase(), exp = String(q.answer).toLowerCase();
      const hit = q.kind === "blank" ? (a.includes(exp) || exp.includes(a)) : exp.split(" ").filter(w => w.length > 3).some(w => a.includes(w));
      applyResult(hit ? "correct" : "incorrect", hit ? "Nice — that matches the key idea." : `The expected answer was: ${q.answer}`);
    }
    setChecking(false);
  };

  // Only asked once the student is wrong or close — that's when their reasoning actually
  // tells us something the correct-answer text alone can't: the specific misconception.
  const explainReasoning = async () => {
    const why = reasoning.trim();
    if (!why || explaining || !result) return;
    setExplaining(true);
    try {
      const raw = await callAI(
        "A student got a study question wrong or only partly right, and just explained their reasoning. In one to two encouraging sentences, name the actual misconception in their reasoning — don't just restate the correct answer.",
        `Question: ${q.prompt}\nExpected answer: ${q.answer}\nStudent's answer: ${input.trim()}\nVerdict: ${result.verdict}\nStudent's reasoning: ${why}`,
        200
      );
      setExtraFeedback(cleanTutor(raw));
    } catch {
      setExtraFeedback("");
    }
    setExplaining(false);
  };

  const vColor = result ? (result.verdict === "correct" ? "#16a34a" : result.verdict === "close" ? "#d97706" : "#ef4444") : col.primary;
  const vBg = result ? (result.verdict === "correct" ? (isDark ? "#16a34a22" : "#f0fdf4") : result.verdict === "close" ? (isDark ? "#d9770622" : "#fffbeb") : (isDark ? "#ef444422" : "#fef2f2")) : T.surface;

  return (
    <div>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12, gap: 8 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <QuickControls T={T} items={[
            { keys: ["Enter"], label: "Check answer" },
            { keys: ["Shift", "Enter"], label: "New line" },
          ]} />
          <div style={{ fontSize: 12, color: T.textMuted }}>{qi + 1} of {questions.length}</div>
        </div>
        <div style={{ fontSize: 11, fontWeight: 700, color: col.primary, background: isDark ? col.primary + "22" : col.light, padding: "3px 10px", borderRadius: 20 }}>{q.label}</div>
      </div>
      <div style={{ background: T.surface, borderRadius: 16, padding: 24, border: `1px solid ${T.border}`, marginBottom: 14 }}>
        <div style={{ fontSize: q.kind === "blank" ? 18 : 22, fontWeight: 700, color: T.text, lineHeight: 1.5 }}>{<MathText>{q.prompt}</MathText>}</div>
        {q.kind === "blank" && q.hint && <div style={{ fontSize: 12, color: T.textMuted, marginTop: 8 }}>Topic: {q.hint}</div>}
      </div>
      {result ? (
        <div>
          <div style={{ padding: 16, borderRadius: 12, background: vBg, color: vColor, marginBottom: 12, fontWeight: 600, lineHeight: 1.5 }}>
            {result.verdict === "correct" ? "Correct! " : result.verdict === "close" ? "Close! " : "Not quite. "}
            <span style={{ fontWeight: 400, fontSize: 13, color: T.text }}>{<MathText>{result.feedback}</MathText>}</span>
            <div style={{ marginTop: 8, fontSize: 12, color: T.textMuted }}><strong style={{ color: T.text }}>Answer:</strong> <MathText>{q.kind === "blank" ? q.answer : q.card.def}</MathText></div>
          </div>

          {result.verdict !== "correct" && (
            extraFeedback ? (
              <div style={{ padding: 14, borderRadius: 12, background: isDark ? col.primary + "14" : col.light, marginBottom: 12, fontSize: 13, lineHeight: 1.6, color: T.text }}>
                <strong style={{ color: col.primary }}>On your reasoning:</strong> <MathText>{extraFeedback}</MathText>
              </div>
            ) : (
              <div style={{ marginBottom: 12 }}>
                <textarea value={reasoning} onChange={e => setReasoning(e.target.value)} placeholder="Why did you answer that? (optional — pinpoints what you don't know yet)" style={{ width: "100%", height: 50, padding: 10, borderRadius: 10, border: `1px solid ${T.border}`, fontSize: 12.5, fontStyle: "italic", resize: "none", marginBottom: 8, background: T.inputBg, color: T.textMuted }} />
                {reasoning.trim() && (
                  <Btn col={col} variant="secondary" onClick={explainReasoning} style={{ width: "100%", padding: 10, opacity: explaining ? 0.6 : 1 }} disabled={explaining}>{explaining ? <>Thinking<Dots /></> : "Explain my reasoning"}</Btn>
                )}
              </div>
            )
          )}

          <Btn col={col} onClick={() => { resetQuestion(); setQi(i => i + 1); }} style={{ width: "100%", padding: 12 }}>{qi + 1 >= questions.length ? "Finish" : "Next"}</Btn>
        </div>
      ) : (
        <div>
          <div style={{ textAlign: "center", marginBottom: 10 }}>
            <button onClick={getHint} disabled={hintLoading} style={{ background: "none", border: "none", cursor: hintLoading ? "default" : "pointer", color: col.primary, fontSize: 12, fontWeight: 600, display: "inline-flex", alignItems: "center", gap: 5, opacity: hintLoading ? 0.6 : 1 }}>
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M8 1.5a4 4 0 0 0-2.2 7.3c.4.3.7.8.7 1.3v.4h3v-.4c0-.5.3-1 .7-1.3A4 4 0 0 0 8 1.5z" /><path d="M6.5 13h3M7 14.5h2" /></svg>
              {hintLoading ? <>Thinking<Dots /></> : hints.length ? "Get another hint" : "Get a hint"}
            </button>
          </div>
          {hints.length > 0 && (
            <div style={{ background: isDark ? col.primary + "12" : col.light, border: `1px solid ${isDark ? col.primary + "33" : col.primary + "22"}`, borderRadius: 12, padding: "10px 14px", marginBottom: 10, display: "flex", flexDirection: "column", gap: 6 }}>
              {hints.map((h, i) => (
                <div key={i} style={{ fontSize: 12.5, color: T.text, lineHeight: 1.5 }}><span style={{ fontWeight: 700, color: col.primary }}>Hint {i + 1}: </span><MathText>{h}</MathText></div>
              ))}
            </div>
          )}
          <textarea value={input} onChange={e => setInput(e.target.value)} onKeyDown={e => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); check(); } }} placeholder={q.kind === "blank" ? "Type the missing word..." : "Type your answer in your own words..."} style={{ width: "100%", height: 80, padding: 12, borderRadius: 12, border: `1px solid ${T.border}`, fontSize: 14, resize: "none", marginBottom: 10, background: T.inputBg, color: T.inputColor }} />
          <Btn col={col} onClick={check} style={{ width: "100%", padding: 12, opacity: input.trim() && !checking ? 1 : 0.5 }} disabled={!input.trim() || checking}>{checking ? <>Checking<Dots /></> : "Check answer"}</Btn>
        </div>
      )}
    </div>
  );
}

// ============================================================
// BIN PAGE
// ============================================================
// Resolves a drop's items into a flat list of real Files, recursing into any dropped folder so
// every file inside it (at any depth) comes along too — a plain `dataTransfer.files` list only
// ever sees files dropped directly, never anything inside a dropped directory. Falls back to the
// flat file list on a browser that doesn't support the entry API at all.
async function filesFromDataTransfer(dataTransfer) {
  const items = dataTransfer?.items;
  if (!items || !items.length) return Array.from(dataTransfer?.files || []);
  const entries = Array.from(items).map(it => it.webkitGetAsEntry && it.webkitGetAsEntry()).filter(Boolean);
  if (!entries.length) return Array.from(dataTransfer.files || []);
  const readAllEntries = (reader) => new Promise((resolve, reject) => {
    const all = [];
    // readEntries only returns a batch at a time (spec'd, and real in Chrome for large folders)
    // — has to be called repeatedly until it comes back empty, not just once.
    const readBatch = () => reader.readEntries((batch) => {
      if (!batch.length) { resolve(all); return; }
      all.push(...batch);
      readBatch();
    }, reject);
    readBatch();
  });
  const out = [];
  const walk = async (entry) => {
    if (entry.isFile) out.push(await new Promise((res, rej) => entry.file(res, rej)));
    else if (entry.isDirectory) {
      for (const child of await readAllEntries(entry.createReader())) await walk(child);
    }
  };
  await Promise.all(entries.map(walk));
  return out;
}

// Reads a File into a base64 data: URI — this is what lets a Resource Bin upload survive a
// reload/re-login. The raw File object and blob: URLs it starts life with can't be serialized
// to Supabase/localStorage (and blob: URLs go invalid the moment the tab that made them closes),
// so the data: URI is the actual persisted form of the file's content.
function fileToDataUrl(file) {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(r.result);
    r.onerror = rej;
    r.readAsDataURL(file);
  });
}

// The inverse: turns a persisted data: URI back into a real File once a reload restores it, so
// every existing file-reading code path (extractFileText, vision base64, PDF/PPTX parsing) keeps
// working on a file that's been through a save/load cycle exactly like a freshly-uploaded one.
function dataUrlToFile(dataUrl, name, type) {
  try {
    const base64 = dataUrl.split(",")[1];
    const bin = atob(base64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new File([bytes], name, { type });
  } catch { return null; }
}

function fileKind(file) {
  const ext = (file.name.split(".").pop() || "").toLowerCase();
  const t = file.type || "";
  if (t.startsWith("image") || ["png", "jpg", "jpeg", "gif", "webp", "heic", "bmp"].includes(ext)) return { label: "IMG", color: "#60a5fa", image: true };
  if (ext === "pdf" || t === "application/pdf") return { label: "PDF", color: "#ef4444" };
  if (["ppt", "pptx", "key"].includes(ext) || t.includes("presentation")) return { label: "PPT", color: "#f97316" };
  if (["xls", "xlsx", "xlsm", "csv", "tsv"].includes(ext) || t.includes("spreadsheet") || t.includes("excel")) return { label: "XLS", color: "#22c55e" };
  if (["doc", "docx", "pages", "rtf"].includes(ext) || t.includes("word")) return { label: "DOC", color: "#2563eb" };
  if (["txt", "md"].includes(ext)) return { label: "TXT", color: "#64748b" };
  if (["mp3", "wav", "m4a", "aac", "ogg"].includes(ext) || t.startsWith("audio")) return { label: "AUD", color: "#8b5cf6", audio: true };
  if (["mp4", "mov", "webm", "mkv", "avi", "m4v", "ogv"].includes(ext) || t.startsWith("video")) return { label: "VID", color: "#ec4899", video: true };
  return { label: "FILE", color: "#94a3b8" };
}

// Audio and video are sent to the AI the same way a photo is — raw bytes (inlineData), not text
// extraction, since there's no text layer to pull out of a lecture recording. Gemini reads the
// modality from the file's mimeType, not from anything F-Minus labels it, so the only thing that
// actually changes per kind is how the prompt describes what the AI is looking at/listening to.
function isMediaKind(kind) { return !!(kind.image || kind.audio || kind.video); }
function mediaNoun(kind) { return kind.video ? "video" : kind.audio ? "audio recording" : "image"; }
// Gemini's inline (base64-in-request) limit is roughly 20MB after base64 inflates the payload
// ~33% — capped well under that so a long lecture recording fails with a clear, actionable
// message instead of a vague timeout or a request the server rejects outright.
const MAX_MEDIA_BYTES = 15 * 1024 * 1024;
function mediaTooLargeReason(file, kind) {
  if (!isMediaKind(kind) || kind.image) return null; // photos are never this big in practice
  if (file.size <= MAX_MEDIA_BYTES) return null;
  const mb = (file.size / (1024 * 1024)).toFixed(0);
  return `"${file.name}" is ${mb}MB — too long for the AI to read in one go (limit is about ${Math.round(MAX_MEDIA_BYTES / (1024 * 1024))}MB). Trim the clip or split it into shorter parts, then try again.`;
}

// Pull readable text out of a .pptx (a ZIP of XML) with no external library:
// parse the ZIP central directory, inflate each slide with DecompressionStream, grab <a:t> runs.
async function extractPptxText(file) {
  const buf = new Uint8Array(await file.arrayBuffer());
  const dv = new DataView(buf.buffer);
  const decoder = new TextDecoder();
  // locate End Of Central Directory record
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0 && i >= buf.length - 22 - 65536; i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) return "";
  const cdCount = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  const entries = [];
  for (let i = 0; i < cdCount; i++) {
    if (dv.getUint32(p, true) !== 0x02014b50) break;
    const method = dv.getUint16(p + 10, true);
    const compSize = dv.getUint32(p + 20, true);
    const nameLen = dv.getUint16(p + 28, true);
    const extraLen = dv.getUint16(p + 30, true);
    const commentLen = dv.getUint16(p + 32, true);
    const localOffset = dv.getUint32(p + 42, true);
    const name = decoder.decode(buf.subarray(p + 46, p + 46 + nameLen));
    entries.push({ name, method, compSize, localOffset });
    p += 46 + nameLen + extraLen + commentLen;
  }
  const slides = entries
    .filter(e => /^ppt\/slides\/slide\d+\.xml$/.test(e.name))
    .sort((a, b) => parseInt(a.name.match(/\d+/)[0]) - parseInt(b.name.match(/\d+/)[0]));
  const unent = (s) => s.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'");
  let out = "";
  for (const e of slides) {
    const lo = e.localOffset;
    if (dv.getUint32(lo, true) !== 0x04034b50) continue;
    const dataStart = lo + 30 + dv.getUint16(lo + 26, true) + dv.getUint16(lo + 28, true);
    const comp = buf.subarray(dataStart, dataStart + e.compSize);
    let xml = "";
    try {
      if (e.method === 0) xml = decoder.decode(comp);
      else if (e.method === 8) {
        const stream = new Blob([comp]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
        xml = await new Response(stream).text();
      } else continue;
    } catch (err) { continue; }
    // <a:t> almost always carries attributes in real PowerPoint output (xml:space="preserve"
    // on nearly every run with leading/trailing whitespace, which is most of them) — a bare
    // `<a:t>` match silently dropped the majority of a real deck's actual text, which is why
    // extraction was coming back too short/empty and falling back to filename-only generation.
    const runs = (xml.match(/<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>/g) || []).map(m => unent(m.replace(/<a:t(?:\s[^>]*)?>|<\/a:t>/g, "")));
    const slideText = runs.join(" ").trim();
    if (slideText) out += slideText + "\n\n";
  }
  return out.trim();
}

// Extract text from common study files. Returns "" when there's nothing readable.
// Pull the text layer out of a PDF (e.g. a Google Doc exported as PDF) using pdf.js.
// Returns "" for scanned/image-only PDFs that have no selectable text.
// Uses the same bundled pdfjs-dist package (via loadPdfjs(), defined above) that Bin's PDF
// annotation view already relies on — this used to fetch a totally different, older pdf.js
// build live from a third-party CDN instead, which fails outright on any network that blocks
// third-party scripts (very common on school networks/filtered wifi) and doesn't match the
// version actually bundled with the app. Loading the real installed package removes that
// entire class of failure.
async function extractPdfText(file) {
  const pdfjsLib = await loadPdfjs();
  const data = new Uint8Array(await file.arrayBuffer());
  const pdf = await pdfjsLib.getDocument({ data }).promise;
  let out = "";
  const maxPages = Math.min(pdf.numPages, 50);
  for (let p = 1; p <= maxPages; p++) {
    const page = await pdf.getPage(p);
    const content = await page.getTextContent();
    // Rebuild lines: pdf.js gives items with positions; join, breaking on end-of-line markers.
    let line = "";
    let pageText = "";
    for (const item of content.items) {
      line += item.str;
      if (item.hasEOL) { pageText += line + "\n"; line = ""; }
      else line += " ";
    }
    if (line.trim()) pageText += line + "\n";
    // Only append this page (and its "[Page N]" marker) if it actually had text. Without this
    // check, a page with zero selectable text — a scan, a photo saved as PDF — still got its
    // marker appended unconditionally, so a completely textless PDF came back as "[Page 1]"
    // instead of "": non-empty, so every caller's `if (text)` treated it as real content found,
    // even though there's nothing in it — the exact silent-failure this function's own doc
    // comment above promises callers won't happen.
    if (pageText.trim()) out += pageText + `\n[Page ${p}]\n\n`;
  }
  return out.trim();
}

// A PDF with no embedded text layer — a phone-scanned worksheet, a photocopied handout, a
// textbook page saved straight to PDF from a scanner app — isn't actually unreadable, it's
// just pictures rather than text. extractPdfText above correctly returns "" for one of these
// (there's genuinely no text to pull out), but every caller used to treat that the same as a
// truly broken file: skip it, tell the student "couldn't read this." A plain photo of the exact
// same page already works fine because it goes through vision — this renders each page to an
// image so a scanned PDF can go through that same path instead of being silently given up on.
// Capped at a handful of pages: a whole scanned textbook chapter would blow the request payload,
// and the material actually being asked about is almost always in the first several pages.
const MAX_SCANNED_PDF_PAGES = 8;
async function scannedPdfPageImages(file) {
  try {
    const pdfjsLib = await loadPdfjs();
    const data = new Uint8Array(await file.arrayBuffer());
    const pdf = await pdfjsLib.getDocument({ data }).promise;
    const maxPages = Math.min(pdf.numPages, MAX_SCANNED_PDF_PAGES);
    const images = [];
    for (let p = 1; p <= maxPages; p++) {
      const page = await pdf.getPage(p);
      const viewport = page.getViewport({ scale: 1.5 });
      const canvas = document.createElement("canvas");
      canvas.width = viewport.width;
      canvas.height = viewport.height;
      await page.render({ canvasContext: canvas.getContext("2d"), viewport }).promise;
      images.push(canvas.toDataURL("image/png").split(",")[1]);
    }
    return images;
  } catch { return []; } // caller falls back to its existing "couldn't read" handling
}

// A real phone photo runs 8-25MB at 3000-4000+px on the long edge — nothing like the small
// test images this app was mostly built and checked against. The vision model doesn't need
// that resolution to read a page of text or a diagram; it just needs the content legible, and
// sending it full-size was making every image-based AI call painfully slow (a real ~9MB photo
// measured at over a minute for a single call, in a Bin generate that fires the same image
// through TWO calls back to back — generation, then fact-check), slow enough on a real mobile
// upload to plausibly exceed the server's own request timeout and land as a hard failure rather
// than just a wait. Downscaling to a still-plenty-legible size before it ever leaves the browser
// fixes the cause instead of the symptom. Returns the ORIGINAL file's own type/data unresized if
// anything about the resize fails (a corrupt image, an unsupported format) — a slow request that
// still works beats a fast one that doesn't happen at all.
async function resizeImageForAI(file, maxDim = 1600, quality = 0.85) {
  try {
    // A phone photo taken in portrait (or any non-zero rotation) is usually stored as raw
    // sideways/upside-down pixels PLUS an EXIF tag saying how to rotate it for display —
    // photo apps respect that tag, but createImageBitmap's default ignores it, so the image
    // sent to the AI ends up genuinely sideways even though it looks correct everywhere else.
    // "from-image" forces the EXIF rotation to actually be applied before it's drawn below.
    const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
    const scale = Math.min(1, maxDim / Math.max(bitmap.width, bitmap.height));
    const w = Math.max(1, Math.round(bitmap.width * scale));
    const h = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = w; canvas.height = h;
    canvas.getContext("2d").drawImage(bitmap, 0, 0, w, h);
    bitmap.close();
    const dataUrl = canvas.toDataURL("image/jpeg", quality);
    return { base64: dataUrl.split(",")[1], mediaType: "image/jpeg" };
  } catch {
    return { base64: await new Promise((res, rej) => {
      const r = new FileReader();
      r.onload = () => res(r.result.split(",")[1]);
      r.onerror = rej;
      r.readAsDataURL(file);
    }), mediaType: file.type };
  }
}

// Formats the app RECOGNIZES (file picker accepts them, fileKind labels them) but has no
// actual parser for — old binary Office formats, Keynote, Pages, RTF. Without this check,
// uploading one of these silently produces zero extracted text every single time (not an
// occasional failure), which used to either get papered over by generating from just the
// filename (removed — that's how the "Protists" hallucination happened) or show a generic
// "couldn't read that" message that doesn't explain there's a real, fixable reason: the file
// needs to be re-exported in a format the app can actually read.
function unsupportedFormatReason(file) {
  const ext = (file.name.split(".").pop() || "").toLowerCase();
  if (ext === "ppt") return `"${file.name}" is the old PowerPoint format (.ppt) — open it in PowerPoint or Google Slides and re-save/export it as .pptx, then upload that instead.`;
  if (ext === "doc") return `"${file.name}" is the old Word format (.doc) — open it in Word or Google Docs and re-save/export it as .docx, then upload that instead.`;
  if (ext === "key") return `"${file.name}" is a Keynote file — export it as .pptx or .pdf from Keynote, then upload that instead.`;
  if (ext === "pages") return `"${file.name}" is a Pages file — export it as .docx or .pdf from Pages, then upload that instead.`;
  if (ext === "rtf") return `"${file.name}" is Rich Text (.rtf) — open it and re-save as .docx or .txt, then upload that instead.`;
  return null;
}

async function extractFileText(file) {
  const ext = (file.name.split(".").pop() || "").toLowerCase();
  const cap = (s) => (s || "").slice(0, 12000);
  try {
    if (["txt", "md", "csv", "tsv"].includes(ext)) return cap(await file.text());
    if (ext === "pdf") return cap(await extractPdfText(file));
    if (["xlsx", "xls", "xlsm"].includes(ext)) {
      const wb = XLSX.read(await file.arrayBuffer(), { type: "array" });
      return cap(wb.SheetNames.map(n => `Sheet: ${n}\n${XLSX.utils.sheet_to_csv(wb.Sheets[n])}`).join("\n\n"));
    }
    if (ext === "docx") {
      const mammoth = mammothNS.default || mammothNS;
      const res = await mammoth.extractRawText({ arrayBuffer: await file.arrayBuffer() });
      return cap(res.value);
    }
    if (ext === "pptx") return cap(await extractPptxText(file));
  } catch (err) { return ""; }
  return "";
}

// ============================================================
// FILE ANNOTATION (highlight boxes, note pins, freehand drawing, starring)
// Shared by images and rendered PDF pages — everything is stored as normalized
// (0-1) coordinates relative to the page/image box, so it survives resizing.
// ============================================================
const MARK_COLORS = ["#fbbf24", "#4ade80", "#60a5fa", "#fb7185", "#c084fc"];

function StarIcon({ filled, color, size = 15 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 20 20" fill={filled ? color : "none"} stroke={color} strokeWidth="1.5" strokeLinejoin="round">
      <path d="M10 1.5l2.6 5.4 5.9.8-4.3 4.1 1 5.9L10 14.9l-5.2 2.8 1-5.9L1.5 7.7l5.9-.8z" />
    </svg>
  );
}

// A small floating textbox anchored next to a mark — star it, write a note, delete it.
function NotePopover({ mark, onUpdate, onDelete, onClose, onAskAI, style, T, col }) {
  const [text, setText] = useState(mark.note || "");
  return (
    <div onClick={e => e.stopPropagation()} onPointerDown={e => e.stopPropagation()} style={{
      position: "absolute", width: 190, background: T.surface, border: `1px solid ${T.border}`, borderRadius: 10,
      padding: 10, boxShadow: "var(--sh-md)", zIndex: 20, ...style,
    }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 6 }}>
        <button onClick={() => onUpdate(mark.id, { starred: !mark.starred })} title="Star this" style={{ background: "none", border: "none", cursor: "pointer", padding: 0, color: mark.starred ? "#f59e0b" : T.textMuted, display: "flex" }}>
          <StarIcon filled={mark.starred} color={mark.starred ? "#f59e0b" : T.textMuted} />
        </button>
        <button onClick={() => { onDelete(mark.id); onClose(); }} title="Delete" style={{ background: "none", border: "none", cursor: "pointer", color: "#ef4444", fontSize: 15, lineHeight: 1 }}>×</button>
      </div>
      <textarea autoFocus value={text} onChange={e => setText(e.target.value)} onBlur={() => onUpdate(mark.id, { note: text })} placeholder="Add a note…" style={{ width: "100%", height: 50, fontSize: 12, border: `1px solid ${T.border}`, borderRadius: 6, padding: 6, resize: "none", background: T.inputBg, color: T.inputColor, boxSizing: "border-box" }} />
      {onAskAI && (
        <button onClick={() => { onUpdate(mark.id, { note: text }); onAskAI({ ...mark, note: text }); onClose(); }} style={{ marginTop: 6, width: "100%", display: "flex", alignItems: "center", justifyContent: "center", gap: 5, background: "none", border: `1px solid ${col.primary}`, color: col.primary, borderRadius: 6, padding: "5px 0", fontSize: 11, fontWeight: 700, cursor: "pointer" }}>
          <svg width="11" height="11" viewBox="0 0 18 19" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><circle cx="9" cy="6" r="4" /><path d="M2 17c0-3.3 3.1-6 7-6s7 2.7 7 6" /><path d="M9 10v2M7 12h4" /></svg>
          Ask AI about this
        </button>
      )}
      <button onClick={() => { onUpdate(mark.id, { note: text }); onClose(); }} style={{ marginTop: 6, width: "100%", background: col.primary + "22", color: col.primary, border: "none", borderRadius: 6, padding: "5px 0", fontSize: 11, fontWeight: 700, cursor: "pointer" }}>Done</button>
    </div>
  );
}

// Crops a normalized region {x,y,w,h} (0-1, relative to the full image) out of a full-resolution
// source image — a PDF page render or a plain uploaded photo — into its own small image. This is
// what lets "Ask AI about this" on a boxed region hand the AI exactly what's inside the box
// instead of only a vague on-page location description ("the top-left area").
function cropImageToDataUrl(srcUrl, box) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      try {
        const sx = Math.max(0, box.x * img.naturalWidth), sy = Math.max(0, box.y * img.naturalHeight);
        const sw = Math.max(1, Math.min(img.naturalWidth - sx, box.w * img.naturalWidth));
        const sh = Math.max(1, Math.min(img.naturalHeight - sy, box.h * img.naturalHeight));
        const canvas = document.createElement("canvas");
        canvas.width = Math.round(sw); canvas.height = Math.round(sh);
        canvas.getContext("2d").drawImage(img, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL("image/png"));
      } catch (e) { reject(e); }
    };
    img.onerror = reject;
    img.src = srcUrl;
  });
}

// Wraps one image or one rendered PDF-page canvas with a highlight/pin/draw overlay.
// Highlight and Draw are both freehand strokes (drag = paint, like a real highlighter/pen) —
// they only differ in stroke weight/opacity. Both are click-to-select in Select mode via an
// invisible wide hit-path, so a stroke can always be starred, noted, or deleted afterward.
// `imageUrl` is the full-resolution source (the same URL `children` renders) — used only to
// crop out a boxed region for "Ask AI about this" when there's no text layer to quote instead.
function MarkerLayer({ page, marks, tool, color, thickness, onAdd, onUpdate, onDelete, onAskAI, pageText, imageUrl, T, col, children }) {
  const containerRef = useRef(null);
  const [drawPoints, setDrawPoints] = useState(null);
  const [openNoteId, setOpenNoteId] = useState(null);
  const [editingTextId, setEditingTextId] = useState(null);
  const [selStart, setSelStart] = useState(null); // "select" tool dragging a fresh region to ask about
  const [selNow, setSelNow] = useState(null);
  const [askBox, setAskBox] = useState(null); // { x, y, w, h } — the finished selection, showing the Ask AI prompt
  const [cropping, setCropping] = useState(false);

  const toNorm = (e) => {
    const rect = containerRef.current.getBoundingClientRect();
    return { x: (e.clientX - rect.left) / rect.width, y: (e.clientY - rect.top) / rect.height };
  };

  const handleDown = (e) => {
    e.preventDefault();
    const p = toNorm(e);
    if (tool === "select") {
      setAskBox(null);
      setSelStart(p); setSelNow(p);
    } else if (tool === "pin") {
      const id = "m" + Date.now() + Math.random();
      onAdd({ id, kind: "pin", page, x: p.x, y: p.y, color, note: "", starred: false });
      setOpenNoteId(id);
    } else if (tool === "text") {
      const id = "m" + Date.now() + Math.random();
      onAdd({ id, kind: "textbox", page, x: p.x, y: p.y, color, text: "", note: "", starred: false });
      setEditingTextId(id);
    } else {
      setDrawPoints([p]);
    }
  };
  const handleMove = (e) => {
    if ((tool === "highlight" || tool === "draw") && drawPoints) setDrawPoints(prev => [...prev, toNorm(e)]);
    else if (tool === "select" && selStart) setSelNow(toNorm(e));
  };
  const handleUp = () => {
    if ((tool === "highlight" || tool === "draw") && drawPoints && drawPoints.length > 1) {
      onAdd({ id: "m" + Date.now() + Math.random(), kind: tool, page, points: drawPoints, color, width: thickness, note: "", starred: false });
    }
    if (tool === "select" && selStart && selNow) {
      const x = Math.min(selStart.x, selNow.x), y = Math.min(selStart.y, selNow.y);
      const w = Math.abs(selNow.x - selStart.x), h = Math.abs(selNow.y - selStart.y);
      if (w > 0.02 && h > 0.02) setAskBox({ x, y, w, h });
      setSelStart(null); setSelNow(null);
    }
    setDrawPoints(null);
  };

  const pageMarks = marks.filter(m => m.page === page);
  const strokes = pageMarks.filter(m => m.kind === "draw" || m.kind === "highlight");
  const pins = pageMarks.filter(m => m.kind === "pin");
  const textboxes = pageMarks.filter(m => m.kind === "textbox");
  const openMark = openNoteId ? pageMarks.find(m => m.id === openNoteId) : null;
  const toPts = (pts) => pts.map(p => `${p.x * 100},${p.y * 100}`).join(" ");

  // Rough on-page location — only used as a fallback when there's no text layer to read
  // from (plain images, or a box drawn where pdf.js found no text).
  const describeRegion = (b) => {
    const cx = b.x + b.w / 2, cy = b.y + b.h / 2;
    const v = cy < 0.33 ? "top" : cy > 0.66 ? "bottom" : "middle";
    const h = cx < 0.33 ? "left" : cx > 0.66 ? "right" : "center";
    return `the ${v === "middle" && h === "center" ? "center" : `${v}-${h}`} area${page > 1 ? ` of page ${page}` : ""}`;
  };
  // The actual words inside a boxed region, read back from pdf.js's text layer — this is
  // what lets "ask AI about this" quote the real selected text instead of guessing a location.
  const extractBoxText = (b) => {
    if (!pageText || !pageText.length) return "";
    return pageText
      .filter(it => {
        const cx = it.nx + it.nw / 2, cy = it.ny + it.nh / 2;
        return cx >= b.x && cx <= b.x + b.w && cy >= b.y && cy <= b.y + b.h;
      })
      .map(it => it.str)
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
  };

  return (
    <div
      ref={containerRef}
      onPointerDown={handleDown} onPointerMove={handleMove} onPointerUp={handleUp}
      style={{ position: "relative", width: "100%", cursor: tool === "select" ? "crosshair" : "crosshair", touchAction: "none" }}
    >
      {children}
      <svg viewBox="0 0 100 100" preserveAspectRatio="none" style={{ position: "absolute", inset: 0, width: "100%", height: "100%", pointerEvents: "none" }}>
        {strokes.map(m => (
          <g key={m.id}>
            <polyline points={toPts(m.points)} fill="none" stroke={m.color} strokeLinecap="round" strokeLinejoin="round" vectorEffect="non-scaling-stroke"
              strokeWidth={m.width || (m.kind === "highlight" ? 14 : 2.4)} opacity={m.kind === "highlight" ? 0.4 : 1} />
            {tool === "select" && (
              <polyline points={toPts(m.points)} fill="none" stroke="transparent" strokeWidth={16} strokeLinecap="round" strokeLinejoin="round" vectorEffect="non-scaling-stroke"
                style={{ pointerEvents: "stroke", cursor: "pointer" }} onClick={e => { e.stopPropagation(); setOpenNoteId(m.id); }} />
            )}
            {m.starred && <circle cx={m.points[0].x * 100} cy={m.points[0].y * 100} r="1.6" fill="#f59e0b" vectorEffect="non-scaling-stroke" style={{ pointerEvents: "none" }} />}
          </g>
        ))}
        {drawPoints && drawPoints.length > 1 && (
          <polyline points={toPts(drawPoints)} fill="none" stroke={color} strokeLinecap="round" strokeLinejoin="round" vectorEffect="non-scaling-stroke"
            strokeWidth={thickness} opacity={tool === "highlight" ? 0.4 : 0.8} />
        )}
        {selStart && selNow && (
          <rect x={Math.min(selStart.x, selNow.x) * 100} y={Math.min(selStart.y, selNow.y) * 100}
            width={Math.abs(selNow.x - selStart.x) * 100} height={Math.abs(selNow.y - selStart.y) * 100}
            fill={col.primary + "22"} stroke={col.primary} strokeWidth={1.5} strokeDasharray="4 3" vectorEffect="non-scaling-stroke" />
        )}
        {askBox && (
          <rect x={askBox.x * 100} y={askBox.y * 100} width={askBox.w * 100} height={askBox.h * 100}
            fill={col.primary + "14"} stroke={col.primary} strokeWidth={1.5} vectorEffect="non-scaling-stroke" />
        )}
      </svg>
      {pins.map(m => (
        <button key={m.id} onClick={e => { e.stopPropagation(); setOpenNoteId(m.id); }} title={m.note || "Note"}
          style={{ position: "absolute", left: `${m.x * 100}%`, top: `${m.y * 100}%`, transform: "translate(-50%,-90%)", background: "none", border: "none", cursor: "pointer", padding: 0, pointerEvents: "auto", filter: "drop-shadow(0 1px 2px rgba(0,0,0,0.4))" }}
        >
          <StarIcon filled color={m.color} size={20} />
        </button>
      ))}
      {textboxes.map(m => (
        editingTextId === m.id ? (
          <textarea
            key={m.id} autoFocus value={m.text} onClick={e => e.stopPropagation()} onPointerDown={e => e.stopPropagation()}
            onChange={e => onUpdate(m.id, { text: e.target.value })}
            onBlur={() => { if (!m.text.trim()) onDelete(m.id); setEditingTextId(null); }}
            style={{
              position: "absolute", left: `${m.x * 100}%`, top: `${m.y * 100}%`, minWidth: 100, maxWidth: 220,
              fontSize: 13, color: m.color, background: "rgba(255,255,255,0.92)", border: `1.5px dashed ${m.color}`,
              borderRadius: 4, padding: 4, resize: "both", pointerEvents: "auto", zIndex: 5,
            }}
          />
        ) : (
          <div key={m.id} onClick={e => { if (tool === "select") { e.stopPropagation(); setOpenNoteId(m.id); } else if (tool === "text") { e.stopPropagation(); setEditingTextId(m.id); } }}
            style={{
              position: "absolute", left: `${m.x * 100}%`, top: `${m.y * 100}%`, maxWidth: 220,
              fontSize: 13, fontWeight: 600, color: m.color, background: "rgba(255,255,255,0.85)", border: `1px solid ${m.color}66`,
              borderRadius: 4, padding: "2px 5px", cursor: tool === "select" || tool === "text" ? "pointer" : "default",
              pointerEvents: tool === "select" || tool === "text" ? "auto" : "none", whiteSpace: "pre-wrap",
            }}
          >
            {m.text || "…"}
          </div>
        )
      ))}
      {openMark && (
        <NotePopover
          mark={openMark} onUpdate={onUpdate} onDelete={onDelete} onClose={() => setOpenNoteId(null)} onAskAI={onAskAI} T={T} col={col}
          style={{ left: `${Math.min((openMark.x ?? openMark.points[0].x) + 0.02, 0.65) * 100}%`, top: `${(openMark.y ?? openMark.points[0].y) * 100}%` }}
        />
      )}
      {askBox && onAskAI && (
        <div onClick={e => e.stopPropagation()} onPointerDown={e => e.stopPropagation()} style={{
          position: "absolute", left: `${Math.min(askBox.x + askBox.w / 2, 0.7) * 100}%`, top: `${(askBox.y + askBox.h) * 100}%`,
          transform: "translate(-50%,8px)", display: "flex", gap: 6, background: T.surface, border: `1px solid ${T.border}`,
          borderRadius: 8, padding: 6, boxShadow: "var(--sh-md)", zIndex: 21,
        }}>
          <button disabled={cropping} onClick={async () => {
            const box = askBox;
            const selectedText = extractBoxText(box);
            const base = { id: "box" + Date.now(), kind: "box", page, selectedText: selectedText || undefined };
            // Real text under the box (a PDF's text layer) is exact and cheap to quote — no need
            // to also crop an image for it. Without text (a plain photo, or a box drawn over an
            // image/diagram inside a PDF), crop the actual pixels so the AI sees exactly what was
            // boxed instead of just guessing from a vague "top-left area" description.
            if (!selectedText && imageUrl) {
              setCropping(true);
              try {
                const dataUrl = await cropImageToDataUrl(imageUrl, box);
                onAskAI({ ...base, note: "(a specific part of this file I selected — see the attached crop)", image: dataUrl.split(",")[1], mediaType: "image/png" });
              } catch {
                onAskAI({ ...base, note: `(boxed region — ${describeRegion(box)})` });
              }
              setCropping(false);
            } else {
              onAskAI({ ...base, note: selectedText ? `(selected text: "${selectedText.length > 300 ? selectedText.slice(0, 300) + "…" : selectedText}")` : `(boxed region — ${describeRegion(box)})` });
            }
            setAskBox(null);
          }}
            style={{ display: "flex", alignItems: "center", gap: 5, background: "none", border: "none", color: col.primary, cursor: cropping ? "default" : "pointer", fontSize: 12, fontWeight: 700, whiteSpace: "nowrap", opacity: cropping ? 0.6 : 1 }}>
            <svg width="12" height="12" viewBox="0 0 18 19" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><circle cx="9" cy="6" r="4" /><path d="M2 17c0-3.3 3.1-6 7-6s7 2.7 7 6" /><path d="M9 10v2M7 12h4" /></svg>
            {cropping ? <>Reading selection<Dots /></> : "Ask AI about this"}
          </button>
          <button onClick={() => setAskBox(null)} style={{ background: "none", border: "none", color: T.textMuted, cursor: "pointer", fontSize: 14, lineHeight: 1 }}>×</button>
        </div>
      )}
    </div>
  );
}

// Text-preview files (txt/docx/etc.) get real text-selection highlighting instead of
// coordinate boxes, since the content is plain reflowable text, not a fixed image/page.
function AnnotatableText({ text, marks, tool, color, onAdd, onUpdate, onDelete, onAskAI, T, col }) {
  const wrapRef = useRef(null);
  const containerRef = useRef(null);
  const [openNoteId, setOpenNoteId] = useState(null);
  const [popoverPos, setPopoverPos] = useState({ left: 10, top: 10 });

  const handleMouseUp = () => {
    if (tool !== "highlight") return;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !containerRef.current) return;
    const range = sel.getRangeAt(0);
    if (!containerRef.current.contains(range.commonAncestorContainer)) return;
    const pre = range.cloneRange();
    pre.selectNodeContents(containerRef.current);
    pre.setEnd(range.startContainer, range.startOffset);
    const start = pre.toString().length;
    const len = String(sel).length;
    if (len < 1) { sel.removeAllRanges(); return; }
    const rect = range.getBoundingClientRect();
    const wrapRect = wrapRef.current.getBoundingClientRect();
    const id = "m" + Date.now() + Math.random();
    onAdd({ id, kind: "text", page: 1, start, end: start + len, selectedText: String(sel), color, note: "", starred: false });
    setOpenNoteId(id);
    setPopoverPos({ left: Math.min(rect.right - wrapRect.left, wrapRect.width - 200), top: rect.bottom - wrapRect.top + 4 });
    sel.removeAllRanges();
  };

  const textMarks = [...marks].filter(m => m.kind === "text").sort((a, b) => a.start - b.start);
  const segments = [];
  let cursor = 0;
  textMarks.forEach(m => {
    if (m.start > cursor) segments.push({ text: text.slice(cursor, m.start) });
    if (m.end > m.start) segments.push({ text: text.slice(m.start, m.end), mark: m });
    cursor = Math.max(cursor, m.end);
  });
  if (cursor < text.length) segments.push({ text: text.slice(cursor) });
  const openMark = openNoteId ? textMarks.find(m => m.id === openNoteId) : null;

  return (
    <div ref={wrapRef} style={{ position: "relative" }}>
      <div ref={containerRef} onMouseUp={handleMouseUp} style={{ background: T.surface2, borderRadius: 8, padding: 14, marginBottom: 12, fontSize: 13, color: T.text, lineHeight: 1.7, whiteSpace: "pre-wrap", maxHeight: "50vh", overflowY: "auto", cursor: tool === "highlight" ? "text" : "auto" }}>
        {segments.map((s, i) => s.mark ? (
          <mark key={i} onClick={() => setOpenNoteId(s.mark.id)} style={{ background: s.mark.color + "66", color: "inherit", borderRadius: 2, cursor: "pointer" }}>
            {s.mark.starred && "★ "}{s.text}
          </mark>
        ) : <span key={i}>{s.text}</span>)}
      </div>
      {openMark && (
        <NotePopover mark={openMark} onUpdate={onUpdate} onDelete={onDelete} onClose={() => setOpenNoteId(null)} onAskAI={onAskAI} T={T} col={col} style={popoverPos} />
      )}
    </div>
  );
}

// Renders every page of a PDF to a canvas (via pdfjs-dist) so the same highlight/pin/draw
// overlay used for images also works on PDFs, page by page.
function PdfAnnotator({ file, marks, tool, color, thickness, onAdd, onUpdate, onDelete, onAskAI, T, col, fullscreen }) {
  const [pages, setPages] = useState([]);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [landscape, setLandscape] = useState(false); // slide-deck-shaped pages → presentation mode
  const [currentPage, setCurrentPage] = useState(1);

  useEffect(() => {
    let cancelled = false;
    setLoading(true); setFailed(false); setPages([]); setCurrentPage(1);
    (async () => {
      try {
        const pdfjsLib = await loadPdfjs();
        // Read the file's bytes directly rather than pointing pdfjs at the blob: URL — pdfjs's
        // fetch-based loader expects a Content-Length/range-request-capable response, which
        // blob: URLs don't reliably provide across browsers, causing silent load failures.
        const buf = await (file.file || file).arrayBuffer();
        const doc = await pdfjsLib.getDocument({ data: buf }).promise;
        const firstPage = await doc.getPage(1);
        const isLandscape = firstPage.getViewport({ scale: 1 }).width > firstPage.getViewport({ scale: 1 }).height;
        if (!cancelled) setLandscape(isLandscape);
        // Slide decks get rendered sharper since they're viewed one big page at a time in
        // fullscreen; regular multi-page docs stay at a lighter scale for a normal reading size.
        const scale = fullscreen && isLandscape ? 2.6 : 1.4;
        const rendered = [];
        for (let i = 1; i <= doc.numPages; i++) {
          if (cancelled) return;
          const page = i === 1 ? firstPage : await doc.getPage(i);
          const viewport = page.getViewport({ scale });
          const canvas = document.createElement("canvas");
          canvas.width = viewport.width; canvas.height = viewport.height;
          await page.render({ canvasContext: canvas.getContext("2d"), viewport }).promise;
          // Build a real (invisible) pdf.js text layer just to read back each word's on-page
          // position via getBoundingClientRect — reusing pdf.js's own layout math instead of
          // hand-rolling the glyph transform matrices ourselves. This lets a boxed selection
          // resolve to the exact words inside it instead of a vague "top-left area" guess.
          let textItems = [];
          const probe = document.createElement("div");
          probe.style.cssText = `position:absolute; left:-99999px; top:0; width:${viewport.width}px; height:${viewport.height}px; visibility:hidden;`;
          document.body.appendChild(probe);
          try {
            const textContent = await page.getTextContent();
            await new pdfjsLib.TextLayer({ textContentSource: textContent, container: probe, viewport }).render();
            const containerRect = probe.getBoundingClientRect();
            textItems = Array.from(probe.querySelectorAll("span")).map(span => {
              const r = span.getBoundingClientRect();
              return {
                str: span.textContent,
                nx: (r.left - containerRect.left) / containerRect.width,
                ny: (r.top - containerRect.top) / containerRect.height,
                nw: r.width / containerRect.width,
                nh: r.height / containerRect.height,
              };
            }).filter(it => it.str && it.str.trim());
          } catch { /* text layer is a best-effort enhancement — box-select still works without it */ }
          finally { probe.remove(); }
          rendered.push({ num: i, url: canvas.toDataURL(), textItems });
        }
        if (!cancelled) setPages(rendered);
      } catch { if (!cancelled) setFailed(true); }
      if (!cancelled) setLoading(false);
    })();
    return () => { cancelled = true; };
  }, [file.url, fullscreen]);

  const isPresentation = fullscreen && landscape && pages.length > 0;

  // Arrow-key slide navigation, like a real presentation viewer.
  useEffect(() => {
    if (!isPresentation) return;
    const onKey = (e) => {
      if (e.key === "ArrowRight") setCurrentPage(p => Math.min(pages.length, p + 1));
      if (e.key === "ArrowLeft") setCurrentPage(p => Math.max(1, p - 1));
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [isPresentation, pages.length]);

  if (failed) return <div style={{ background: T.surface2, borderRadius: 8, padding: 14, marginBottom: 12, fontSize: 13, color: T.textMuted }}>Couldn&apos;t render this PDF for annotation — use Download above to open it.</div>;
  if (loading) return <div style={{ padding: "30px 0", textAlign: "center", color: T.textMuted, fontSize: 13 }}>Rendering PDF pages…</div>;

  if (isPresentation) {
    const p = pages.find(pg => pg.num === currentPage) || pages[0];
    return (
      <div style={{ marginBottom: 12 }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 16, marginBottom: 12 }}>
          <button onClick={() => setCurrentPage(n => Math.max(1, n - 1))} disabled={currentPage <= 1} style={{ width: 32, height: 32, borderRadius: "50%", border: "none", background: col.light, color: col.primary, cursor: currentPage <= 1 ? "default" : "pointer", opacity: currentPage <= 1 ? 0.4 : 1, display: "flex", alignItems: "center", justifyContent: "center" }}>
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M10 3L5 8l5 5" /></svg>
          </button>
          <span className="stat-num" style={{ fontSize: 13, color: T.textMuted }}>Slide {currentPage} of {pages.length}</span>
          <button onClick={() => setCurrentPage(n => Math.min(pages.length, n + 1))} disabled={currentPage >= pages.length} style={{ width: 32, height: 32, borderRadius: "50%", border: "none", background: col.light, color: col.primary, cursor: currentPage >= pages.length ? "default" : "pointer", opacity: currentPage >= pages.length ? 0.4 : 1, display: "flex", alignItems: "center", justifyContent: "center" }}>
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M6 3l5 5-5 5" /></svg>
          </button>
        </div>
        <MarkerLayer page={p.num} marks={marks} tool={tool} color={color} thickness={thickness} onAdd={onAdd} onUpdate={onUpdate} onDelete={onDelete} onAskAI={onAskAI} pageText={p.textItems} imageUrl={p.url} T={T} col={col}>
          <img src={p.url} alt={`Slide ${p.num}`} style={{ width: "100%", display: "block", borderRadius: 8, border: `1px solid ${T.border}` }} />
        </MarkerLayer>
        {/* Filmstrip — jump straight to any slide */}
        <div style={{ display: "flex", gap: 6, overflowX: "auto", marginTop: 12, paddingBottom: 4 }}>
          {pages.map(pg => (
            <button key={pg.num} onClick={() => setCurrentPage(pg.num)} style={{ flexShrink: 0, padding: 0, border: pg.num === currentPage ? `2px solid ${col.primary}` : `1px solid ${T.border}`, borderRadius: 6, overflow: "hidden", cursor: "pointer", background: "none", width: 84 }}>
              <img src={pg.url} alt={`Slide ${pg.num}`} style={{ width: "100%", display: "block" }} />
            </button>
          ))}
        </div>
      </div>
    );
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16, marginBottom: 12, maxWidth: 760, marginLeft: "auto", marginRight: "auto" }}>
      {pages.map(p => (
        <div key={p.num}>
          <div style={{ fontSize: 11, color: T.textMuted, marginBottom: 4, fontWeight: 700 }}>Page {p.num}</div>
          <MarkerLayer page={p.num} marks={marks} tool={tool} color={color} thickness={thickness} onAdd={onAdd} onUpdate={onUpdate} onDelete={onDelete} onAskAI={onAskAI} pageText={p.textItems} imageUrl={p.url} T={T} col={col}>
            <img src={p.url} alt={`Page ${p.num}`} style={{ width: "100%", display: "block", borderRadius: 6, border: `1px solid ${T.border}` }} />
          </MarkerLayer>
        </div>
      ))}
    </div>
  );
}

function BinPage({ binFiles, setBinFiles, col, isDark, T, navigate, setSets, sets, setNotes, earnBadge, addNotification, addXP, setActiveSet, setStudyMode, soundOn, openFileInTutor, onViewFileChange, askAIAboutMark, markColorLabels, setMarkColorLabels, folders, createFolder, renameFolder, deleteFolder, folderColors, setFolderColor, onNotesGenerated, onAttachFileToTutor, requestConfirm, trackEvent }) {
  const minimal = useContext(MinimalModeContext);
  const mobile = useContext(MobileModeContext);
  const [dragging, setDragging] = useState(false);
  // On a touch device this opens the OS's own native camera app via the file input's capture
  // attribute; on desktop (no native camera app to hand off to) it falls back to the
  // getUserMedia webcam modal instead — see useCanUseNativeCamera's comment.
  const cameraInputRef = useRef(null);
  const canUseNativeCamera = useCanUseNativeCamera();
  const [showCamera, setShowCamera] = useState(false);
  const [working, setWorking] = useState(null);   // id of the file currently being turned into cards
  const [review, setReview] = useState(null);     // { title, cards, sourceNoun, mode, fileId }
  const [noteReview, setNoteReview] = useState(null); // { fileId, drafts: [{title, content}], index } — same "edit before saving" step as the cards/quiz review above; usually one draft, more if the material split into several notes
  const [ready, setReady] = useState(null);       // { fileId, set } once a set is saved — same pattern as Notes
  const [viewFile, setViewFile] = useState(null);
  useEffect(() => { onViewFileChange && onViewFileChange(viewFile ? viewFile.id : null); }, [viewFile]);
  const [viewFullscreen, setViewFullscreen] = useState(false);
  const [viewFileText, setViewFileText] = useState(null);
  const [viewFileLoading, setViewFileLoading] = useState(false);
  const [annotation, setAnnotation] = useState("");
  const [marks, setMarks] = useState([]);
  const [markTool, setMarkTool] = useState("select");
  const openFile = (file) => { setViewFile(file); setAnnotation(file.annotation || ""); setMarks(file.marks || []); setMarkTool("select"); setViewFullscreen(false); };
  const [markColor, setMarkColor] = useState(MARK_COLORS[0]);
  const [highlightWidth, setHighlightWidth] = useState(14);
  const [drawWidth, setDrawWidth] = useState(2.4);
  const addMark = (m) => setMarks(prev => [...prev, m]);
  const updateMark = (id, patch) => setMarks(prev => prev.map(m => m.id === id ? { ...m, ...patch } : m));
  const deleteMark = (id) => setMarks(prev => prev.filter(m => m.id !== id));
  const undoMark = () => setMarks(prev => prev.slice(0, -1));
  const handleAskAIAboutMark = askAIAboutMark ? (mark) => {
    setBinFiles(prev => prev.map(f => f.id === viewFile.id ? { ...f, annotation, marks } : f));
    askAIAboutMark(viewFile.id, mark);
  } : undefined;
  const clearMarks = () => setMarks([]);
  const [renamingFileId, setRenamingFileId] = useState(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [openGenMenu, setOpenGenMenu] = useState(null);  // file id whose "Generate" dropdown is open
  const [genMenuPos, setGenMenuPos] = useState({ top: 0, left: 0 }); // portaled to <body>, so it's positioned in viewport coords
  const [editingColorCode, setEditingColorCode] = useState(false); // color-code legend popover
  const [pickingThickness, setPickingThickness] = useState(false); // thickness popover (circle sizes)
  // Folders — same shared list as Library's and Notes', so a folder can hold sets, notes, AND
  // bin files. No expandedFolder here (unlike Library/Notes) — every Bin folder always shows
  // its files, nothing ever collapses out of view.
  const [renamingFolder, setRenamingFolder] = useState(null);
  const [folderRenameDraft, setFolderRenameDraft] = useState("");
  const startRenameFolder = (f) => { setRenamingFolder(f); setFolderRenameDraft(f); };
  const commitRenameFolder = (f) => { renameFolder(f, folderRenameDraft); setRenamingFolder(null); };
  const [addingFolder, setAddingFolder] = useState(false);
  const [newFolderName, setNewFolderName] = useState("");
  const commitNewFolder = () => { createFolder(newFolderName); setNewFolderName(""); setAddingFolder(false); };
  const [colorPickerFolder, setColorPickerFolder] = useState(null);
  const moveFileToFolder = (id, folderName) => {
    const target = binFiles.find(f => f.id === id);
    if (!target || (target.folder || "") === folderName) return;
    setBinFiles(prev => prev.map(f => f.id === id ? { ...f, folder: folderName } : f));
    addNotification(folderName ? `Moved "${target.name}" to "${folderName}"` : `Removed "${target.name}" from its folder`);
    earnBadge && earnBadge("b46"); // Organizer
  };
  // Multi-select — see useMultiSelect above. A "Select" button arms a circular checkmark on
  // every file; tapping one (or dragging a box over several) toggles them, and a bulk-action
  // bar appears once at least one is checked.
  const { selectMode, setSelectMode, selectedIds: selectedFileIds, setSelectedIds: setSelectedFileIds, toggleSelected: toggleFileSelected, clearSelection, exitSelectMode, marqueeBox, startMarquee } = useMultiSelect("data-bin-file-id");
  const bulkMoveToFolder = (folderName) => {
    setBinFiles(prev => prev.map(f => selectedFileIds.has(f.id) ? { ...f, folder: folderName } : f));
    addNotification(folderName ? `Moved ${selectedFileIds.size} file${selectedFileIds.size === 1 ? "" : "s"} to "${folderName}"` : `Removed ${selectedFileIds.size} file${selectedFileIds.size === 1 ? "" : "s"} from their folder`);
    earnBadge && earnBadge("b46"); // Organizer
    clearSelection();
  };
  const bulkDelete = () => {
    const count = selectedFileIds.size;
    requestConfirm({
      title: `Delete ${count} file${count === 1 ? "" : "s"}?`,
      message: "This can't be undone.",
      confirmLabel: "Delete",
      kind: "delete-file",
      onConfirm: () => {
        if (soundOn) playSound("trash");
        setBinFiles(prev => prev.filter(f => !selectedFileIds.has(f.id)));
        addNotification(`Deleted ${count} file${count === 1 ? "" : "s"}`);
        clearSelection();
      },
    });
  };
  // Drag a file onto a folder header (or the Unfiled bar) to file it there — same
  // pointer-events-based hook Library and Notes already use for sets/notes. Dragging a file
  // that's part of the current multi-selection moves the WHOLE selection, not just the one
  // grabbed — same as dragging one selected icon among several in Finder/Explorer.
  const handleFileDrop = (id, folderName) => {
    if (selectMode && selectedFileIds.has(id) && selectedFileIds.size > 1) bulkMoveToFolder(folderName);
    else moveFileToFolder(id, folderName);
  };
  // Dropping a file (or the current multi-selection) onto the floating Tutor panel attaches
  // it there instead — only the first is actually attachable (the tutor holds one document
  // at a time), so a group drag attaches that one and lets the student know the rest didn't.
  const attachDraggedFileToTutor = (id) => {
    if (!onAttachFileToTutor) return;
    const group = (selectMode && selectedFileIds.has(id) && selectedFileIds.size > 1) ? selectedFileIds : new Set([id]);
    const first = binFiles.find(f => group.has(f.id));
    if (!first) return;
    onAttachFileToTutor(first.id);
    addNotification(group.size > 1 ? `Attached "${first.name}" to the Tutor (only one file at a time — the rest weren't attached).` : `Attached "${first.name}" to the Tutor`);
  };
  const { draggedId: draggedFileId, dragOverFolder, ghostPos: fileGhostPos, draggedLabel: fileDraggedLabel, start: startFileDrag } = useFolderDrag(handleFileDrop, onAttachFileToTutor && attachDraggedFileToTutor);
  const [bulkMoveOpen, setBulkMoveOpen] = useState(false);
  const [bulkMovePos, setBulkMovePos] = useState({ top: 0, left: 0 });
  useEffect(() => {
    const h = (e) => { if (!e.target.closest("[data-menu-root]")) { setOpenGenMenu(null); setEditingColorCode(false); setPickingThickness(false); setBulkMoveOpen(false); } };
    document.addEventListener("mousedown", h);
    return () => document.removeEventListener("mousedown", h);
  }, []);
  const fileInput = useRef();
  const folderInput = useRef();
  // The upload tile's own click picks files; press-and-hold (or right-click) picks a whole
  // folder instead — see useFileOrFolderPress.
  const fileOrFolderPress = useFileOrFolderPress(
    () => fileInput.current?.click(),
    () => folderInput.current?.click(),
  );

  const startRenameFile = (file) => { setRenamingFileId(file.id); setRenameDraft(file.name); };
  const commitRenameFile = (id) => {
    const name = renameDraft.trim();
    setBinFiles(prev => prev.map(f => f.id === id ? { ...f, name: name || f.name } : f));
    // The file-viewer modal holds its own snapshot of the file (`viewFile`), separate from
    // the list — keep it in sync too, or renaming from inside the viewer would leave its
    // header showing the old name until it's closed and reopened.
    setViewFile(v => (v && v.id === id) ? { ...v, name: name || v.name } : v);
    setRenamingFileId(null);
  };

  // Preview the file right here — it's already local (added via an in-browser object URL),
  // so nothing needs to be fetched again. Images render directly, PDFs render in the
  // browser's own PDF viewer, and everything else we can read text from (Word, PowerPoint,
  // Excel, txt/csv/md) shows that extracted text. Download stays available either way.
  useEffect(() => {
    if (!viewFile) { setViewFileText(null); return; }
    const kind = fileKind(viewFile);
    if (kind.image || kind.video || kind.audio || kind.label === "PDF") { setViewFileText(null); return; }
    let cancelled = false;
    setViewFileLoading(true);
    extractFileText(viewFile.file || viewFile).then(text => {
      if (!cancelled) { setViewFileText(text || ""); setViewFileLoading(false); }
    });
    return () => { cancelled = true; };
  }, [viewFile]);
  const studyModes = [
    { id: "flashcards", label: "Flashcards", desc: "Flip through cards and rate how well you know each one." },
    { id: "test",       label: "Test", desc: "A multiple-choice test — questions and answers are shuffled every attempt." },
    { id: "match",      label: "Match", desc: "Race the clock to pair every term with its definition." },
    { id: "learn",      label: "Learn", desc: "Type each definition from memory to lock it in." },
  ];

  const readBase64 = (file) => new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(r.result.split(",")[1]);
    r.onerror = rej;
    r.readAsDataURL(file);
  });

  const addFiles = (files) => {
    if (!files.length) return [];
    const newFiles = files.map(f => ({ id: "f" + Date.now() + Math.random(), name: f.name, size: f.size, type: f.type, url: URL.createObjectURL(f), file: f, dataUrl: null, annotation: "", marks: [], folder: "", added: new Date().toLocaleDateString() }));
    setBinFiles(prev => [...newFiles, ...prev]);
    earnBadge("b8"); if (soundOn) playSound("add"); addNotification(`${files.length} file(s) added`); addXP(5);
    // Capture each file's persistable content in the background — the row and its blob: URL
    // are already usable immediately above; this just fills in what a save actually needs so
    // the file survives a reload instead of quietly disappearing next time you sign in.
    newFiles.forEach(nf => {
      fileToDataUrl(nf.file).then(dataUrl => {
        setBinFiles(prev => prev.map(f => f.id === nf.id ? { ...f, dataUrl } : f));
      }).catch(() => {});
    });
    return newFiles;
  };
  // Dropping anywhere on the Bin page uploads, same as the dedicated drop box below — no need
  // to land the file precisely inside that small box.
  const { active: pageDropActive, zoneProps: pageDropZoneProps } = usePageFileDrop((dataTransfer) => {
    filesFromDataTransfer(dataTransfer).then(addFiles);
  });

  // Turn a file into flashcards OR a quiz, using the file's real content when we can read it.
  // A title for whatever got generated — one file keeps its own name; several use a count, same
  // convention the drag ghost already uses for a multi-selection ("3 files").
  const materialTitle = (files) => files.length > 1 ? `${files.length} files` : files[0].name.replace(/\.[^/.]+$/, "");

  // Turns a list of files into one ordered set of Anthropic-style content blocks — a labeled text
  // block per readable text file, or a labeled text block plus an image/media block per photo,
  // audio, or video file — so a single AI call can be grounded in ALL of them at once instead of
  // just one. Files that are too large or have no real parser are skipped (and reported), not
  // silently dropped or guessed from just their filename.
  const buildMaterialBlocks = async (files) => {
    const blocks = [], readableNames = [], skippedNames = [];
    let n = 0;
    for (const file of files) {
      const kind = fileKind(file);
      const tooLarge = mediaTooLargeReason(file, kind);
      if (tooLarge) { addNotification(tooLarge); skippedNames.push(file.name); continue; }
      if (isMediaKind(kind) && file.file) {
        n++;
        // Photos are downscaled before ever leaving the browser — see resizeImageForAI.
        const { base64, mediaType } = kind.image
          ? await resizeImageForAI(file.file)
          : { base64: await readBase64(file.file), mediaType: file.type };
        blocks.push({ type: "text", text: `Material ${n}: "${file.name}" (${mediaNoun(kind)}, attached below)` });
        blocks.push({ type: kind.image ? "image" : "media", source: { type: "base64", media_type: mediaType, data: base64 } });
        readableNames.push(file.name);
      } else {
        const unsupported = unsupportedFormatReason(file.file || file);
        const text = unsupported ? "" : await extractFileText(file.file || file);
        if (text && text.trim().length > 40) {
          n++;
          blocks.push({ type: "text", text: `Material ${n}: "${file.name}"\n\n${text}` });
          readableNames.push(file.name);
        } else if (!unsupported && kind.label === "PDF") {
          // No text layer — a scan/photo saved as PDF, not a broken file. See scannedPdfPageImages.
          const images = await scannedPdfPageImages(file.file || file);
          if (images.length) {
            n++;
            blocks.push({ type: "text", text: `Material ${n}: "${file.name}" (scanned — ${images.length} page image${images.length === 1 ? "" : "s"} attached below)` });
            images.forEach(img => blocks.push({ type: "image", source: { type: "base64", media_type: "image/png", data: img } }));
            readableNames.push(file.name);
          } else {
            skippedNames.push(file.name);
          }
        } else {
          if (unsupported) addNotification(unsupported);
          skippedNames.push(file.name);
        }
      }
    }
    return { blocks, readableNames, skippedNames };
  };

  // Turn one or more files into flashcards OR a quiz, using their real content when it can be
  // read. Selecting several files and generating from any one of them covers all of them
  // together in a single deck — the same "acts on the whole selection" rule dragging one
  // selected file already follows, not just the one whose button was clicked.
  const makeCards = async (files, mode = "flashcards") => {
    setWorking({ id: files[0].id, mode });
    const isQuiz = mode === "quiz";
    // Shared output schema so generated items can be definitions, real questions, or true/false facts.
    const quizSchema = "Return ONLY a JSON array. Each item is an object {\"type\":\"q\"|\"tf\", \"term\":\"...\", \"def\":\"...\", \"note\":\"...\"}. For \"q\": term is a clear quiz question, def is the correct SHORT answer. For \"tf\": term is a factual statement (make some statements true and some deliberately false), def is exactly \"True\" or \"False\", and note briefly explains why. Include a real mix — at least a third of the items should be \"tf\". Cover the material thoroughly: make as many items as it actually warrants — thin material may only need a handful, rich material can easily need 20-30 or more — never stop early or pad to a round number. No markdown, no extra text. " + MATH_LATEX_RULE;
    const flashSchema = "Return ONLY a JSON array. Each item is an object {\"type\":\"def\"|\"q\"|\"tf\", \"term\":\"...\", \"def\":\"...\", \"note\":\"...\"}. Most items are \"def\" (term + a 1-2 sentence definition). Also include several \"tf\" items (term is a factual statement, some true and some false; def is exactly \"True\" or \"False\"; note explains why) and a few \"q\" items (term is a question, def is the answer). Cover EVERY key term, concept, date, formula, and fact in the material — make as many cards as it actually warrants, thin material may only need a handful, rich material can easily need 20-30 or more, never stop early or pad to a round number. No markdown, no extra text. " + MATH_LATEX_RULE;
    const title = materialTitle(files);
    const sourceNoun = files.length === 1 ? (fileKind(files[0]).image ? "photo" : fileKind(files[0]).audio ? "audio recording" : fileKind(files[0]).video ? "video" : null) : null;
    try {
      const { blocks, readableNames, skippedNames } = await buildMaterialBlocks(files);
      if (!blocks.length) {
        // Couldn't read real content from any of them. Generating from just the filename(s) here
        // would mean inventing content with zero grounding in what was actually uploaded — the
        // exact hallucination risk this app refuses to take. Fail honestly with blank cards to
        // fill in, not a guess.
        addNotification(files.length > 1 ? "Couldn't read the actual content of any of the selected files — add cards manually so nothing gets invented." : `Couldn't read the actual content of "${files[0].name}" — add cards manually so nothing gets invented.`);
        setReview({ title, cards: [{ term: "", def: "" }, { term: "", def: "" }], sourceNoun, mode, fileId: files[0].id });
        setWorking(null);
        return;
      }
      const multi = files.length > 1;
      const system = isQuiz
        ? `You turn the attached study material${multi ? " (several files, labeled Material 1, 2, ...)" : ""} into a single quiz covering all of it. Read/watch/listen to everything provided and test the key facts, terms, definitions, dates, formulas, and concepts covered. ` + NO_HALLUCINATION_RULE + " " + quizSchema
        : `You turn the attached study material${multi ? " (several files, labeled Material 1, 2, ...)" : ""} into a single thorough study deck covering all of it. Read/watch/listen to everything provided and cover every term, definition, date, formula, name, rule, or fact worth memorizing — the small details too. ` + NO_HALLUCINATION_RULE + " " + flashSchema;
      const resp = await fetch(AI_ENDPOINT, {
        method: "POST",
        headers: await aiHeaders(),
        body: JSON.stringify({
          model: "claude-sonnet-4-6", max_tokens: 2500,
          system,
          messages: [{ role: "user", content: [...blocks, { type: "text", text: isQuiz ? "Write one quiz covering everything above." : "Make one complete flashcard deck covering everything above." }] }],
        }),
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data?.error?.message || "generation failed");
      let cards = parseAiJson(data.content?.[0]?.text || "[]");
      cards = await factCheckAgainstSource(cards, { blocks });
      if (files.some(f => fileKind(f).image)) earnBadge("b10"); // Snapper — flashcards from a photo specifically
      if (files.some(f => ["PPT", "XLS"].includes(fileKind(f).label))) earnBadge("b25"); // Deep Diver
      cards = (Array.isArray(cards) ? cards : []).filter(c => c && c.term && c.def).map(c => {
        const type = ["def", "q", "tf"].includes(c.type) ? c.type : "def";
        let def = String(c.def);
        if (type === "tf") def = /^\s*t(rue)?\b/i.test(def) ? "True" : "False";
        return { term: String(c.term), def, type, note: c.note ? String(c.note) : "" };
      });
      if (!cards.length) throw new Error("no cards");
      setReview({ title, cards, sourceNoun, mode, fileId: files[0].id });
      if (skippedNames.length) addNotification(`Generated from ${readableNames.length} of ${files.length} files — couldn't read "${skippedNames.join('", "')}".`);
    } catch {
      addNotification("Couldn't generate automatically — add items manually");
      setReview({ title, cards: [{ term: "", def: "" }, { term: "", def: "" }], sourceNoun, mode, fileId: files[0].id });
    }
    setWorking(null);
  };

  // Read one or more files' content and write organized study notes straight into the Notes tab.
  // Usually lands as one note, but material that genuinely spans multiple big, distinct topics
  // splits into several separate notes instead of one forced into being a single overstuffed
  // wall of bullets — see the guide prompt below. Either way, every draft then goes through two
  // more passes before the student ever sees it: factCheckNotesAgainstSource (strips anything
  // not actually in the source) and reviewNotesStructure (fixes sectioning/organization) — a
  // real "generate, then check the work" loop instead of trusting one shot to get it right.
  const makeNotes = async (files) => {
    setWorking({ id: files[0].id, mode: "notes" });
    const fallbackTitle = materialTitle(files);
    const guide = `You write real, well-organized study notes from a student's uploaded material — the kind of clean, sectioned notes you'd find on Studocu or a top student's Notion page. NEVER a single flat wall of 20-50 bullet points sitting under one title — that is the single worst, laziest way to take notes, and it is not acceptable here.

Structure rules (these matter just as much as getting the content right):
- Read the material and decide its real topical sections yourself, then give each one its own line starting with "## " in normal Title Case (not all capitals), prefixed with one emoji that fits it — e.g. "## 📅 Assessment Information", "## 🗺️ The Five Themes of Geography". Never dump everything under one heading, and never use just one "## " for the whole note.
- Whenever a "## " section is actually a set of several distinct NAMED items — the 5 themes of geography, the 3 groups of colonies, several vocabulary terms, several eras, several characters — give EACH named item its OWN "### " sub-heading (its actual name, e.g. "### Movement", "### Northern Colonies (New England)"), not one shared bullet list that just lists all of them in a row. This is the single most common way these notes go wrong, so default to it whenever you notice a section is really "N things of the same kind."
- Under a "### " sub-heading for one named item, use short bullets that each lead with a bolded label before the colon — {{bold}}Definition:{{/bold}}, {{bold}}Example:{{/bold}}, or whatever labels actually fit that item (e.g. "• {{bold}}Human Movement:{{/bold}} involves physical transportation", "• {{bold}}Idea Movement:{{/bold}} fads spreading through TV, radio, and magazines") — instead of one long plain-prose sentence bullet trying to say the same thing.
- Keep the bullet list under any single heading short and focused — roughly 3 to 8 "• " bullets. Needing a lot more than that under one heading is the signal to add "### " sub-headings (or, per the next paragraph, split off an entirely separate note) instead of letting the list grow.
- Use a "!!! " callout sparingly, only for a genuinely important warning or must-know fact — not on every section. Use a markdown-style table (a "| Header | Header |" row, then "| --- | --- |", then data rows) when content is naturally tabular (comparisons, conjugations, formulas with meanings) — don't force either where it doesn't fit.
- Wrap a key term in {{bold}}...{{/bold}} the first time it's actually defined, and {{italic}}...{{/italic}} for gentle emphasis elsewhere — never markdown ** or __.
- Start each note with a one-line overview (no heading), and end it with a section titled exactly "## Key Takeaways" that only recaps points already covered above in that same note.

If the material genuinely spans multiple big, distinct topics or units — not just several sub-points of one topic, but something like two separate chapters or two unrelated subjects in one upload — each big enough to deserve its own complete set of notes rather than being force-fit into one, write that many SEPARATE notes instead of one giant note, each one fully following the structure rules above and each with its own specific title. Otherwise, write exactly one note. Splitting is about genuinely distinct topics, not an excuse to avoid using "### " sub-headings within one topic.

${NO_HALLUCINATION_RULE}

Return ONLY a JSON array of note objects, no markdown fences, no extra text: [{"title": "short specific title for this note", "content": "the full notes text, formatted per every structure rule above"}] — one array entry per note (just one entry in the ordinary case where the material is one cohesive topic).`;
    let drafts = [];
    try {
      const { blocks, readableNames, skippedNames } = await buildMaterialBlocks(files);
      if (!blocks.length) {
        addNotification(files.length > 1 ? "Couldn't read the actual content of any of the selected files — try others." : `Couldn't read the actual content of "${files[0].name}" — try another file.`);
        setWorking(null);
        return;
      }
      const multi = files.length > 1;
      const resp = await fetch(AI_ENDPOINT, {
        method: "POST", headers: await aiHeaders(),
        body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 4000, system: guide,
          messages: [{ role: "user", content: [...blocks, { type: "text", text: multi ? "Read/watch/listen to everything above and write study notes covering all of it, following the structure rules exactly." : "Read/watch/listen to everything above and write study notes from it, following the structure rules exactly." }] }] }),
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data?.error?.message || "generation failed");
      let parsed = parseAiJson(data.content?.[0]?.text || "");
      if (!Array.isArray(parsed)) parsed = parsed ? [parsed] : [];
      parsed = parsed
        .map(n => ({ title: String(n?.title || "").trim() || fallbackTitle, content: String(n?.content || "").trim() }))
        .filter(n => n.content);
      if (!parsed.length) throw new Error("empty");
      // Fact-check, then a structural self-review, on each draft note in turn — "check your
      // work" as an actual second and third pass, not just a stronger first-pass prompt.
      for (const draft of parsed) {
        let content = await factCheckNotesAgainstSource(draft.content, { blocks });
        content = await reviewNotesStructure(content);
        content = cleanTutor(content); // strip any stray markdown / render real math symbols
        if (content) drafts.push({ title: draft.title, content });
      }
      if (!drafts.length) throw new Error("empty");
      // Same "review before it's saved" step the cards/quiz flow already gets — land in
      // editable drafts first instead of writing straight to Notes.
      setNoteReview({ fileId: files[0].id, drafts, index: 0 });
      if (skippedNames.length) addNotification(`Notes generated from ${readableNames.length} of ${files.length} files — couldn't read "${skippedNames.join('", "')}".`);
    } catch {
      addNotification("Couldn't generate notes from that file — try another one.");
    }
    setWorking(null);
  };

  const saveNoteReview = () => {
    const noteFolder = "From Bin";
    const stamp = Date.now();
    const toSave = noteReview.drafts
      .map(d => ({ title: d.title.trim() || "New Note", content: d.content.trim() }))
      .filter(d => d.content);
    if (!toSave.length) { addNotification("Add some content before saving"); return; }
    const newNotes = toSave.map((d, i) => ({ id: `n${stamp}${i}`, title: d.title, content: d.content, subject: "Other", folder: noteFolder, updated: new Date().toLocaleDateString() }));
    setNotes(prev => [...newNotes, ...prev]);
    trackEvent("note_created", { source: "bin_generate", count: newNotes.length });
    addXP(20 * newNotes.length); earnBadge("b16");
    setNoteReview(null);
    addNotification(newNotes.length === 1 ? `Notes saved to your Notes tab from "${newNotes[0].title}"` : `${newNotes.length} notes saved to your Notes tab.`);
    // Lands on Notes with the folder this note was just filed into already open, instead of
    // the flat list — same as onNotesGenerated's caller wires up for the Library-equivalent.
    onNotesGenerated ? onNotesGenerated(noteFolder) : navigate("notes");
  };

  // Snap a photo — just adds it to the Bin like any other upload, same as dropping or
  // picking a file. Generating a set from it is a separate, deliberate step (the "Generate"
  // menu on the file itself), not something that fires the instant a photo is taken.
  const snap = (file) => { addFiles([file]); };

  const updateCard = (i, key, val) => setReview(r => ({ ...r, cards: r.cards.map((c, j) => j === i ? { ...c, [key]: val } : c) }));

  const saveReview = () => {
    const cards = review.cards.filter(c => c.term.trim() && c.def.trim());
    if (!cards.length) { addNotification("Add at least one complete item"); return; }
    const isQuiz = review.mode === "quiz";
    const newSet = {
      id: "s" + Date.now(), title: review.title.trim() || "New Set", subject: "Other", folder: "From Bin", color: isQuiz ? "#f59e0b" : "#c084fc",
      cards: cards.map((c, i) => ({ id: "c" + Date.now() + i, term: c.term, def: c.def, type: c.type || "def", note: c.note || "", confidence: 0 })),
    };
    setSets(prev => [newSet, ...prev]);
    trackEvent("set_created", { source: "bin_generate", cardCount: newSet.cards.length, isQuiz });
    addXP(25);
    // Same pattern as Notes: land back on the file with a "Study as" choice covering all
    // four modes, instead of some paths force-starting Test and others just redirecting
    // to Library with no choice at all.
    setReady({ fileId: review.fileId, set: newSet });
    setReview(null);
    addNotification(`"${newSet.title}" saved with ${cards.length} ${isQuiz ? "questions" : "cards"} — pick a study mode below.`);
  };

  const tile = { borderRadius: 16, padding: mobile ? "12px 12px" : "26px 20px", textAlign: "center", cursor: "pointer", transition: "all 0.2s" };

  // Folders — same shared list as Library's and Notes', so a folder can hold sets, notes, AND
  // bin files. `folders` state can hold an empty folder; the merge with any `.folder` actually
  // present on a file is what lets a folder still show even if only `folders` knows about it.
  const folderNames = [...new Set([...folders, ...binFiles.map(f => (f.folder || "").trim()).filter(Boolean)])].sort((a, b) => a.localeCompare(b));
  const unfiledFiles = binFiles.filter(f => !(f.folder || "").trim());

  const fileRow = (file, i) => {
    const kind = fileKind(file);
    return (
      <div key={file.id} className="card rise" data-bin-file-id={file.id}
        // Dragging a file that's part of the current selection drags the whole group — the
        // ghost label says "N files" and every selected row dims, not just the one grabbed.
        onPointerDown={startFileDrag(file.id, (selectMode && selectedFileIds.has(file.id) && selectedFileIds.size > 1) ? `${selectedFileIds.size} files` : file.name)}
        // In Select mode, tapping anywhere on the row (not just the small circle) toggles
        // it — guardClick skips the toggle when the pointer gesture that just ended was
        // actually a drag-to-folder, so a real drag doesn't also flip the checkmark.
        // Not wrapped in guardFileClick — that guard exists to stop a real drag's trailing
        // click from double-firing, but it also swallowed ordinary clicks whenever a click's
        // natural few pixels of cursor jitter (trackpads especially) crossed the drag-arm
        // threshold, which made "click anywhere to select" feel broken. Nothing else competes
        // for a click on this row while in Select mode, so there's nothing left to guard.
        onClick={selectMode ? (e => { if (!e.target.closest("button, a, input, textarea, select")) toggleFileSelected(file.id); }) : undefined}
        // Double-click opens the same preview the "View" button does — skipped in Select mode,
        // where a click already means something else (toggling the checkmark).
        onDoubleClick={!selectMode ? (e => { if (!e.target.closest("button, a, input, textarea, select")) openFile(file); }) : undefined}
        style={{
          background: T.surface, borderRadius: 14, padding: 14, animationDelay: `${i * 40}ms`,
          opacity: (draggedFileId === file.id || (draggedFileId && selectMode && selectedFileIds.has(draggedFileId) && selectedFileIds.has(file.id))) ? 0.4 : 1,
          cursor: selectMode ? "pointer" : "grab", touchAction: "none", userSelect: "none", WebkitUserSelect: "none",
        }}>
        <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
          {/* Circular selection mark — same shape as the photo-picker checkmarks in Google
              Photos/Drive: an outlined circle that fills solid with a check once selected.
              Only shown once "Select" is on, so the row stays uncluttered by default. */}
          {selectMode && (
            <button
              onClick={() => toggleFileSelected(file.id)}
              title={selectedFileIds.has(file.id) ? "Deselect" : "Select"}
              style={{
                width: 20, height: 20, borderRadius: "50%", flexShrink: 0, padding: 0,
                border: `2px solid ${selectedFileIds.has(file.id) ? col.primary : T.border}`,
                background: selectedFileIds.has(file.id) ? col.primary : "transparent",
                cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", transition: "background 0.12s, border-color 0.12s",
              }}
            >
              {selectedFileIds.has(file.id) && (
                <svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="#fff" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round"><path d="M2.5 6.3l2.6 2.6L9.5 3.6" /></svg>
              )}
            </button>
          )}
          <div style={{ fontSize: 10, fontWeight: 800, letterSpacing: "0.04em", color: "#fff", background: kind.color, borderRadius: 8, padding: "5px 7px", flexShrink: 0, minWidth: 34, textAlign: "center" }}>
            {kind.label}
          </div>
          <div style={{ flex: 1, minWidth: 0 }}>
            {renamingFileId === file.id ? (
              <input
                autoFocus value={renameDraft} onChange={e => setRenameDraft(e.target.value)}
                onKeyDown={e => { if (e.key === "Enter") commitRenameFile(file.id); if (e.key === "Escape") setRenamingFileId(null); }}
                onBlur={() => commitRenameFile(file.id)}
                style={{ width: "100%", fontSize: 13, fontWeight: 600, color: T.text, background: T.inputBg, border: `1px solid ${col.primary}`, borderRadius: 6, padding: "2px 6px", outline: "none" }}
              />
            ) : (
              <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <div style={{ fontWeight: 600, fontSize: 13, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: T.text }}>{file.name}</div>
                <button onClick={() => startRenameFile(file)} title="Rename" style={{ background: "none", border: "none", cursor: "pointer", color: T.textMuted, flexShrink: 0, padding: 0, display: "flex" }}>
                  <svg width="12" height="12" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M9.5 2.5l2 2-6.5 6.5H3v-2z" /></svg>
                </button>
              </div>
            )}
            <div style={{ fontSize: 11, color: T.textMuted }}>{(file.size / 1024).toFixed(1)} KB — {file.added}</div>
          </div>
          <div style={{ display: "flex", gap: 6, flexShrink: 0, alignItems: "center" }}>
            <button onClick={() => openFile(file)} style={{ padding: "6px 12px", background: isDark ? col.primary + "22" : col.light, color: col.primary, border: "none", borderRadius: 8, cursor: "pointer", fontSize: 11, fontWeight: 600 }}>View</button>

            {/* Generate — the three "turn this file into study material" actions grouped
                under one menu instead of three separate buttons competing for attention.
                Portaled to <body>: the row has a CSS animation (.rise) that ends on a
                transform, which permanently pins the row to its own stacking context —
                without a portal, this dropdown's z-index only wins against elements
                inside that same row, so it'd render behind any later row. */}
            {!kind.video && <div style={{ position: "relative" }}>
              <button onClick={(e) => {
                if (openGenMenu === file.id) { setOpenGenMenu(null); return; }
                const r = e.currentTarget.getBoundingClientRect();
                // Clamp against the viewport: the button sits flush against the row's right edge,
                // so on a narrow/phone screen anchoring the menu at the button's own left edge ran
                // it off the right side entirely — its "Notes"/"Sets" options existed but weren't
                // reachable by touch. 210px covers the widest label ("Sets (N files)") with room
                // to spare; 80px covers the two-item menu's height for the same reason vertically.
                const left = Math.min(r.left, window.innerWidth - 210 - 8);
                const top = Math.min(r.bottom + 4, window.innerHeight - 80 - 8);
                setGenMenuPos({ top: Math.max(8, top), left: Math.max(8, left) });
                setOpenGenMenu(file.id);
              }} disabled={!!working} style={{ display: "flex", alignItems: "center", gap: 4, padding: "6px 12px", background: isDark ? "#16a34a22" : "#f0fdf4", color: "#16a34a", border: "none", borderRadius: 8, cursor: working ? "default" : "pointer", fontSize: 11, fontWeight: 600, opacity: working && working.id !== file.id ? 0.5 : 1 }}>
                {working && working.id === file.id ? <>Working ({working.mode})<Dots /></> : "Generate"}
                {!(working && working.id === file.id) && <svg width="9" height="9" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M2 3.5L5 6.5L8 3.5" /></svg>}
              </button>
              {openGenMenu === file.id && (() => {
                // Generating from a file that's part of the current multi-selection covers the
                // WHOLE selection, not just the one whose "Generate" button was clicked — same
                // "acts on the whole group" rule dragging a selected file already follows.
                // The clicked file goes first so the "Working…" indicator lands on the row that
                // was actually clicked, not wherever the first selected file happens to sit.
                const group = (selectMode && selectedFileIds.has(file.id) && selectedFileIds.size > 1)
                  ? [file, ...binFiles.filter(f => selectedFileIds.has(f.id) && f.id !== file.id)]
                  : [file];
                const suffix = group.length > 1 ? ` (${group.length} files)` : "";
                return createPortal(
                <div data-menu-root style={{ position: "fixed", top: genMenuPos.top, left: genMenuPos.left, zIndex: 400, background: T.surface, border: `1px solid ${T.border}`, borderRadius: 10, boxShadow: "var(--sh-lg)", overflow: "hidden", minWidth: 140 }}>
                  <button onClick={() => { setOpenGenMenu(null); makeNotes(group); }} style={{ display: "block", width: "100%", textAlign: "left", padding: "9px 14px", background: "none", border: "none", cursor: "pointer", fontSize: 13, color: T.text }}>Notes{suffix}</button>
                  <button onClick={() => { setOpenGenMenu(null); makeCards(group, "flashcards"); }} title="A study set — usable as flashcards, a test, match, or learn mode" style={{ display: "block", width: "100%", textAlign: "left", padding: "9px 14px", background: "none", border: "none", cursor: "pointer", fontSize: 13, color: T.text }}>Sets{suffix}</button>
                </div>,
                document.body
                );
              })()}
            </div>}
            <button onClick={() => requestConfirm({
              title: `Delete "${file.name}"?`,
              message: "This can't be undone.",
              confirmLabel: "Delete",
              kind: "delete-file",
              onConfirm: () => {
                if (soundOn) playSound("trash");
                setBinFiles(prev => prev.filter(f => f.id !== file.id));
                setSelectedFileIds(prev => { if (!prev.has(file.id)) return prev; const next = new Set(prev); next.delete(file.id); return next; });
              },
            })} title="Delete" style={{ width: 28, height: 28, borderRadius: 8, background: "none", border: "none", cursor: "pointer", color: "#ef4444", display: "flex", alignItems: "center", justifyContent: "center" }}>
              <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M3 5h10M6.5 5V3.5h3V5M4.5 5l.5 8h6l.5-8" /></svg>
            </button>
          </div>
        </div>
        {ready && ready.fileId === file.id && (
          <div style={{ marginTop: 12, paddingTop: 12, borderTop: `1px solid ${T.border}`, display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            <span style={{ fontSize: 12, color: T.textMuted, marginRight: 2 }}>Study as:</span>
            {studyModes.map(m => (
              <button key={m.id} onClick={() => { setActiveSet(ready.set); setStudyMode(m.id); navigate("study"); }} title={m.desc} style={{ padding: "6px 14px", background: isDark ? col.primary + "22" : col.light, color: col.primary, border: "none", borderRadius: 10, cursor: "pointer", fontSize: 12, fontWeight: 600 }}>{m.label}</button>
            ))}
            <button onClick={() => navigate("library")} style={{ marginLeft: "auto", background: "none", border: "none", cursor: "pointer", color: T.textMuted, fontSize: 12, fontWeight: 600 }}>View in Sets →</button>
          </div>
        )}
      </div>
    );
  };

  return (
    <div {...pageDropZoneProps} style={{ padding: "32px 24px 24px", maxWidth: "max(820px, 67%)", margin: "0 auto", position: "relative" }}>
      {pageDropActive && (
        <div style={{ position: "fixed", inset: 0, zIndex: 300, display: "flex", alignItems: "center", justifyContent: "center", pointerEvents: "none", background: isDark ? "rgba(0,0,0,0.45)" : "rgba(255,255,255,0.6)" }}>
          <div style={{ padding: "16px 28px", borderRadius: 16, border: `2px dashed ${col.primary}`, background: isDark ? col.primary + "18" : "#fff" }}>
            <div style={{ fontSize: 14.5, fontWeight: 700, color: col.primary }}>Drop to add to your Resource Bin</div>
          </div>
        </div>
      )}
      {/* Title + "+ Folder" share one header row, same position as Notes' and Library's. */}
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8, gap: 10, flexWrap: "wrap" }}>
        <div className={minimal ? "display-face" : ""} style={{ fontWeight: 700, fontSize: minimal ? 28 : 20, color: T.text }}>Resource Bin</div>
        <div style={{ display: "flex", gap: 8 }}>
          <Btn col={col} variant={selectMode ? "primary" : "secondary"} onClick={() => selectMode ? exitSelectMode() : setSelectMode(true)}>{selectMode ? "Done" : "Select"}</Btn>
          {selectMode && <Btn col={col} variant="secondary" onClick={() => setSelectedFileIds(new Set(binFiles.map(f => f.id)))}>Select All</Btn>}
          <Btn col={col} variant="secondary" onClick={() => setAddingFolder(true)}>+ Folder</Btn>
        </div>
      </div>
      {/* The explainer paragraph is helpful on desktop but just eats a phone screen — hide it there. */}
      {!mobile && <p style={{ fontSize: 13, color: T.textMuted, marginBottom: 18 }}>Drop in files (or a whole folder) or snap a photo of your notes. We will turn them into flashcards, a quiz, or ready-made study notes.</p>}

      <div data-tour="bin" style={{ display: "flex", gap: mobile ? 8 : 12, marginBottom: mobile ? 12 : 18, marginTop: mobile ? 12 : 0, flexWrap: "wrap" }}>
        <div onDrop={e => { e.preventDefault(); setDragging(false); filesFromDataTransfer(e.dataTransfer).then(addFiles); }}
          onDragOver={e => { e.preventDefault(); setDragging(true); }}
          onDragLeave={() => setDragging(false)}
          {...fileOrFolderPress}
          title={mobile ? undefined : "Click to pick files — press and hold (or right-click) to pick a whole folder"}
          style={{ ...tile, flex: "2 1 320px", border: `2px dashed ${dragging ? col.primary : T.border}`, background: dragging ? (isDark ? col.primary + "11" : col.light) : T.surface2 }}>
          <div style={{ fontSize: 14, fontWeight: 600, color: T.text }}>{mobile ? "Tap to upload files" : "Drop files (or a folder) here or click to upload"}</div>
          {!mobile && <div style={{ fontSize: 12, color: T.textMuted, marginTop: 3 }}>PDF, Word, PowerPoint, Excel, images, audio, video</div>}
        </div>
        <div onClick={() => canUseNativeCamera ? cameraInputRef.current?.click() : setShowCamera(true)}
          style={{ ...tile, flex: "1 1 160px", border: `2px solid ${T.border}`, background: T.surface, display: "flex", flexDirection: mobile ? "row" : "column", alignItems: "center", justifyContent: "center", gap: mobile ? 8 : 0 }}>
          <svg width={mobile ? 20 : 30} height={mobile ? 20 : 30} fill="none" stroke={col.primary} strokeWidth="1.6" strokeLinecap="round" style={{ marginBottom: mobile ? 0 : 6 }}><rect x="3" y="8" width="24" height="18" rx="3"/><circle cx="15" cy="17" r="5"/><path d="M11 8l1.5-3h5L18 8"/></svg>
          <div style={{ fontSize: 14, fontWeight: 600, color: T.text }}>Snap a photo</div>
          {!mobile && <div style={{ fontSize: 12, color: T.textMuted, marginTop: 3 }}>Notes, textbook, whiteboard</div>}
        </div>
        <input ref={fileInput} type="file" multiple style={{ display: "none" }} onChange={e => { addFiles(Array.from(e.target.files)); e.target.value = ""; }} />
        {/* webkitdirectory/directory turn this second hidden input into a folder-only picker —
            a single native input can't offer both "pick loose files" and "pick a whole folder"
            at once, so the tile's press-and-hold/right-click gesture opens this one instead of
            fileInput — see useFileOrFolderPress. */}
        <input ref={folderInput} type="file" webkitdirectory="" directory="" mozdirectory="" multiple style={{ display: "none" }} onChange={e => { addFiles(Array.from(e.target.files)); e.target.value = ""; }} />
      </div>
      <input ref={cameraInputRef} type="file" accept="image/*" capture="environment" style={{ display: "none" }} onChange={e => { const f = e.target.files[0]; e.target.value = ""; if (f) snap(f); }} />
      <CameraCapture open={showCamera} col={col} isDark={isDark} T={T} onClose={() => setShowCamera(false)} onCapture={(file) => { setShowCamera(false); snap(file); }} />

      {addingFolder && (
        <div style={{ display: "flex", gap: 8, marginBottom: 16 }}>
          <Input
            T={T} autoFocus value={newFolderName} onChange={e => setNewFolderName(e.target.value)}
            placeholder="Folder name"
            onKeyDown={e => { if (e.key === "Enter") commitNewFolder(); if (e.key === "Escape") { setAddingFolder(false); setNewFolderName(""); } }}
            style={{ flex: 1 }}
          />
          <Btn col={col} onClick={commitNewFolder}>Add</Btn>
          <Btn col={col} variant="ghost" onClick={() => { setAddingFolder(false); setNewFolderName(""); }}>Cancel</Btn>
        </div>
      )}

      {/* Bulk-action bar — appears once at least one file is checked. */}
      {selectedFileIds.size > 0 && (
        <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 14, padding: "8px 8px 8px 14px", background: isDark ? col.primary + "18" : col.light, borderRadius: 10 }}>
          <span style={{ fontSize: 13, fontWeight: 700, color: T.text }}>{selectedFileIds.size} selected</span>
          <div style={{ position: "relative", marginLeft: "auto" }}>
            <button onClick={(e) => {
              if (bulkMoveOpen) { setBulkMoveOpen(false); return; }
              const r = e.currentTarget.getBoundingClientRect();
              setBulkMovePos({ top: r.bottom + 4, left: r.right - 150 });
              setBulkMoveOpen(true);
            }} style={{ padding: "6px 12px", background: T.surface, border: `1px solid ${T.border}`, borderRadius: 8, cursor: "pointer", fontSize: 12, fontWeight: 600, color: T.text }}>Move to folder</button>
            {bulkMoveOpen && createPortal(
              <div data-menu-root style={{ position: "fixed", top: bulkMovePos.top, left: bulkMovePos.left, zIndex: 400, background: T.surface, border: `1px solid ${T.border}`, borderRadius: 10, boxShadow: "var(--sh-lg)", overflow: "hidden", minWidth: 150, maxHeight: 240, overflowY: "auto" }}>
                <button onClick={() => { setBulkMoveOpen(false); bulkMoveToFolder(""); }} style={{ display: "block", width: "100%", textAlign: "left", padding: "9px 14px", background: "none", border: "none", cursor: "pointer", fontSize: 13, color: T.text }}>Unfiled</button>
                {folderNames.map(f => (
                  <button key={f} onClick={() => { setBulkMoveOpen(false); bulkMoveToFolder(f); }} style={{ display: "block", width: "100%", textAlign: "left", padding: "9px 14px", background: "none", border: "none", cursor: "pointer", fontSize: 13, color: T.text }}>{f}</button>
                ))}
              </div>,
              document.body
            )}
          </div>
          <button onClick={bulkDelete} style={{ padding: "6px 12px", background: "none", border: "none", cursor: "pointer", fontSize: 12, fontWeight: 600, color: "#ef4444" }}>Delete</button>
          <button onClick={clearSelection} style={{ padding: "6px 12px", background: "none", border: "none", cursor: "pointer", fontSize: 12, fontWeight: 600, color: T.textMuted }}>Cancel</button>
        </div>
      )}

      <div onPointerDown={startMarquee} style={{ display: "flex", flexDirection: "column", gap: 10, position: "relative", touchAction: selectMode ? "none" : undefined }}>
        {folderNames.map(f => {
          const items = binFiles.filter(file => (file.folder || "").trim() === f);
          const isRenaming = renamingFolder === f;
          return (
            <div key={f} style={{ border: `1px solid ${dragOverFolder === f ? col.primary : T.border}`, borderRadius: 10, overflow: "hidden" }}>
              {/* Unlike Library/Notes, a Bin folder is never collapsed — every file always
                  stays visible here, so nothing in the Bin can go missing behind a click. */}
              <div data-drop-folder={f} style={{ display: "flex", alignItems: "center", gap: 4, height: 42, padding: "0 8px 0 14px", background: dragOverFolder === f ? (isDark ? col.primary + "14" : col.light) : "transparent" }}>
                <div style={{ flex: 1, minWidth: 0, display: "flex", alignItems: "center", gap: 8, height: "100%" }}>
                  <TablerIcon id="bin" size={14} color={folderColors[f] || T.textMuted} />
                  {isRenaming ? (
                    <input
                      autoFocus value={folderRenameDraft} onChange={e => setFolderRenameDraft(e.target.value)}
                      onKeyDown={e => { if (e.key === "Enter") commitRenameFolder(f); if (e.key === "Escape") setRenamingFolder(null); }}
                      onBlur={() => commitRenameFolder(f)}
                      style={{ flex: 1, minWidth: 0, fontSize: 13, fontWeight: 600, color: T.text, background: T.inputBg, border: `1px solid ${col.primary}`, borderRadius: 6, padding: "3px 6px", outline: "none" }}
                    />
                  ) : (
                    <span style={{ fontSize: 13, fontWeight: 600, color: T.text, flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{f}</span>
                  )}
                  {!isRenaming && <span style={{ fontSize: 12, color: T.textMuted }}>{items.length}</span>}
                </div>
                {!isRenaming && (
                  <button onClick={() => setColorPickerFolder(o => o === f ? null : f)} title="Folder color" style={{ width: 14, height: 14, borderRadius: "50%", background: folderColors[f] || "transparent", border: `1.5px solid ${folderColors[f] || T.textMuted}`, cursor: "pointer", flexShrink: 0, padding: 0 }} />
                )}
                {!isRenaming && (
                  <button onClick={() => startRenameFolder(f)} title="Rename folder" style={{ background: "none", border: "none", cursor: "pointer", color: T.textMuted, flexShrink: 0, padding: 4, display: "flex" }}>
                    <svg width="13" height="13" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M9.5 2.5l2 2-6.5 6.5H3v-2z" /></svg>
                  </button>
                )}
                {!isRenaming && (
                  <button onClick={() => deleteFolder(f)} title="Delete folder" style={{ background: "none", border: "none", cursor: "pointer", color: T.textMuted, fontSize: 15, lineHeight: 1, flexShrink: 0, padding: "0 4px" }}>×</button>
                )}
              </div>
              {colorPickerFolder === f && (
                <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "0 14px 10px", borderTop: `1px solid ${T.border}`, paddingTop: 10 }}>
                  {FOLDER_COLORS.map(c => (
                    <button key={c} onClick={() => { setFolderColor(f, folderColors[f] === c ? null : c); setColorPickerFolder(null); }} style={{ width: 18, height: 18, borderRadius: "50%", background: c, border: folderColors[f] === c ? "2px solid #1e293b" : "2px solid transparent", cursor: "pointer" }} />
                  ))}
                </div>
              )}
              {/* Also a drop target — not just the title bar above — so dropping a dragged
                  file anywhere in the box files it here, no need to hit the title. */}
              <div data-drop-folder={f} style={{ display: "flex", flexDirection: "column", gap: 10, padding: 10, borderTop: `1px solid ${T.border}`, background: dragOverFolder === f ? (isDark ? col.primary + "0c" : col.light) : "transparent" }}>
                {items.length ? items.map((file, i) => fileRow(file, i)) : (
                  <div style={{ padding: "6px 4px", fontSize: 12, color: T.textMuted }}>No files in this folder yet — drop one here, or use the folder icon on a file to move it.</div>
                )}
              </div>
            </div>
          );
        })}
        {(unfiledFiles.length > 0 || draggedFileId) && (
          <div
            data-drop-folder=""
            style={{ border: `1px solid ${dragOverFolder === "" ? col.primary : "transparent"}`, borderRadius: 10, padding: dragOverFolder === "" && !unfiledFiles.length ? 10 : 0 }}
          >
            {unfiledFiles.length > 0 ? (
              <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>{unfiledFiles.map((file, i) => fileRow(file, i))}</div>
            ) : (
              <div style={{ padding: "10px 4px", fontSize: 12, color: T.textMuted, textAlign: "center" }}>Drop here to unfile</div>
            )}
          </div>
        )}
        {binFiles.length === 0 && <EmptyState T={T} col={col} title="Your bin is empty" hint="Drop a file or snap a photo above to get started." />}
      </div>
      <DragGhost ghostPos={fileGhostPos} label={fileDraggedLabel} col={col} T={T} />
      <MarqueeOverlay box={marqueeBox} col={col} isDark={isDark} />

      {review && (
        <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.6)", zIndex: 300, display: "flex", alignItems: "center", justifyContent: "center", padding: 20 }}>
          <div style={{ background: T.surface, borderRadius: 16, padding: 24, maxWidth: 640, width: "100%", maxHeight: "85vh", overflowY: "auto", border: `1px solid ${T.border}` }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 6 }}>
              <div style={{ fontWeight: 700, fontSize: 16, color: T.text }}>{review.mode === "quiz" ? "Review your quiz" : "Review your flashcards"}</div>
              <button onClick={() => setReview(null)} style={{ background: "none", border: "none", cursor: "pointer", fontSize: 20, color: T.textMuted }}>×</button>
            </div>
            <div style={{ fontSize: 12, color: T.textMuted, marginBottom: 12 }}>{review.cards.length} {review.mode === "quiz" ? "questions" : "cards"} generated{review.sourceNoun ? ` from your ${review.sourceNoun}` : ""}. Edit anything before {review.mode === "quiz" ? "starting" : "saving"}.</div>
            <Input T={T} value={review.title} onChange={e => setReview(r => ({ ...r, title: e.target.value }))} placeholder="Set title" style={{ width: "100%", marginBottom: 12, fontWeight: 600 }} />
            <div style={{ display: "flex", flexDirection: "column", gap: 8, marginBottom: 12 }}>
              {review.cards.map((c, i) => (
                <div key={i} style={{ background: T.surface2, border: `1px solid ${T.border}`, borderRadius: 10, padding: 10, display: "flex", gap: 8, alignItems: "flex-start" }}>
                  <div style={{ width: 22, height: 22, background: isDark ? col.primary + "33" : col.light, borderRadius: 6, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 11, fontWeight: 700, color: col.primary, flexShrink: 0, marginTop: 2 }}>{i + 1}</div>
                  <Input T={T} value={c.term} onChange={e => updateCard(i, "term", e.target.value)} placeholder={review.mode === "quiz" ? "Question" : "Term"} style={{ flex: 1 }} />
                  <Input T={T} value={c.def} onChange={e => updateCard(i, "def", e.target.value)} placeholder={review.mode === "quiz" ? "Answer" : "Definition"} style={{ flex: 2 }} />
                  <button onClick={() => setReview(r => ({ ...r, cards: r.cards.filter((_, j) => j !== i) }))} style={{ background: "none", border: "none", cursor: "pointer", color: "#ef4444", fontSize: 16, flexShrink: 0, marginTop: 4 }}>×</button>
                </div>
              ))}
            </div>
            <div style={{ display: "flex", gap: 10 }}>
              <button onClick={() => setReview(r => ({ ...r, cards: [...r.cards, { term: "", def: "" }] }))} style={{ flex: 1, padding: 10, background: T.surface2, border: `1px dashed ${T.border}`, borderRadius: 10, cursor: "pointer", fontSize: 13, color: T.textMuted }}>+ Add {review.mode === "quiz" ? "Question" : "Card"}</button>
              <Btn col={col} onClick={saveReview} style={{ flex: 2, padding: 10 }}>{review.mode === "quiz" ? "Start Quiz" : "Save to Library"}</Btn>
            </div>
          </div>
        </div>
      )}

      {/* Same "review before it's saved" step as the cards/quiz modal above — generated notes
          used to write straight to the Notes tab with no chance to fix anything first. */}
      {noteReview && (() => {
        const multiDraft = noteReview.drafts.length > 1;
        const idx = Math.min(noteReview.index, noteReview.drafts.length - 1);
        const draft = noteReview.drafts[idx];
        const updateDraft = (patch) => setNoteReview(r => ({ ...r, drafts: r.drafts.map((d, i) => i === idx ? { ...d, ...patch } : d) }));
        const removeDraft = () => setNoteReview(r => {
          const nextDrafts = r.drafts.filter((_, i) => i !== idx);
          if (!nextDrafts.length) return null;
          return { ...r, drafts: nextDrafts, index: Math.min(idx, nextDrafts.length - 1) };
        });
        return (
        <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.6)", zIndex: 300, display: "flex", alignItems: "center", justifyContent: "center", padding: 20 }}>
          <div style={{ background: T.surface, borderRadius: 16, padding: 24, maxWidth: 640, width: "100%", maxHeight: "85vh", overflowY: "auto", border: `1px solid ${T.border}` }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 6 }}>
              <div style={{ fontWeight: 700, fontSize: 16, color: T.text }}>Review your notes{multiDraft ? ` (${idx + 1} of ${noteReview.drafts.length})` : ""}</div>
              <button onClick={() => setNoteReview(null)} style={{ background: "none", border: "none", cursor: "pointer", fontSize: 20, color: T.textMuted }}>×</button>
            </div>
            <div style={{ fontSize: 12, color: T.textMuted, marginBottom: 12 }}>
              {multiDraft
                ? "This material covered more than one big topic, so it split into separate notes — page through and edit each before saving."
                : "Generated from your file. Edit anything before saving."} Lines starting with &quot;## &quot; are headings, &quot;### &quot; are sub-headings, and &quot;• &quot; are bullets.
            </div>
            {multiDraft && (
              <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 12 }}>
                <button onClick={() => setNoteReview(r => ({ ...r, index: Math.max(0, idx - 1) }))} disabled={idx === 0} style={{ padding: "6px 10px", borderRadius: 8, border: `1px solid ${T.border}`, background: "none", color: T.text, cursor: idx === 0 ? "default" : "pointer", opacity: idx === 0 ? 0.4 : 1, fontSize: 12, fontWeight: 600 }}>← Prev</button>
                <button onClick={() => setNoteReview(r => ({ ...r, index: Math.min(r.drafts.length - 1, idx + 1) }))} disabled={idx === noteReview.drafts.length - 1} style={{ padding: "6px 10px", borderRadius: 8, border: `1px solid ${T.border}`, background: "none", color: T.text, cursor: idx === noteReview.drafts.length - 1 ? "default" : "pointer", opacity: idx === noteReview.drafts.length - 1 ? 0.4 : 1, fontSize: 12, fontWeight: 600 }}>Next →</button>
                <button onClick={removeDraft} style={{ marginLeft: "auto", padding: "6px 10px", borderRadius: 8, border: "none", background: "none", color: T.textMuted, cursor: "pointer", fontSize: 12, fontWeight: 600, textDecoration: "underline" }}>Remove this note</button>
              </div>
            )}
            <Input T={T} value={draft.title} onChange={e => updateDraft({ title: e.target.value })} placeholder="Note title" style={{ width: "100%", marginBottom: 12, fontWeight: 600 }} />
            <textarea
              value={draft.content} onChange={e => updateDraft({ content: e.target.value })}
              placeholder="Note content"
              style={{ width: "100%", minHeight: 320, padding: "10px 12px", borderRadius: 10, border: `1px solid ${T.border}`, background: T.inputBg, color: T.inputColor, fontSize: 13, lineHeight: 1.6, fontFamily: "inherit", resize: "vertical", marginBottom: 12 }}
            />
            <Btn col={col} onClick={saveNoteReview} style={{ width: "100%", padding: 10 }}>{multiDraft ? `Save All ${noteReview.drafts.length} Notes` : "Save to Notes"}</Btn>
          </div>
        </div>
        );
      })()}

      {viewFile && (
        // Clicking the backdrop closes the preview, same as the × button — the content panel
        // stops the click from bubbling up to here, so clicking inside (including annotation
        // tools) never accidentally closes it.
        <div onClick={() => setViewFile(null)} style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.6)", zIndex: 300, display: "flex", alignItems: "center", justifyContent: "center", padding: viewFullscreen ? 0 : 20 }}>
          <div onClick={e => e.stopPropagation()} style={viewFullscreen ? { background: isDark ? "#141a24" : T.surface, width: "100%", height: "100%", overflowY: "auto" } : { background: isDark ? "#141a24" : T.surface, borderRadius: 16, padding: 24, maxWidth: 680, width: "100%", maxHeight: "85vh", overflowY: "auto", border: `1px solid ${T.border}` }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14, gap: 10, padding: viewFullscreen ? "20px 24px 0" : 0 }}>
              {renamingFileId === viewFile.id ? (
                <input
                  autoFocus value={renameDraft} onChange={e => setRenameDraft(e.target.value)}
                  onClick={e => e.stopPropagation()}
                  onKeyDown={e => { if (e.key === "Enter") commitRenameFile(viewFile.id); if (e.key === "Escape") setRenamingFileId(null); }}
                  onBlur={() => commitRenameFile(viewFile.id)}
                  style={{ flex: 1, minWidth: 0, fontWeight: 700, fontSize: 14, color: T.text, background: T.inputBg, border: `1px solid ${col.primary}`, borderRadius: 6, padding: "3px 8px", outline: "none" }}
                />
              ) : (
                <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                  <div style={{ fontWeight: 700, color: T.text, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{viewFile.name}</div>
                  <button onClick={() => startRenameFile(viewFile)} title="Rename" style={{ background: "none", border: "none", cursor: "pointer", color: T.textMuted, flexShrink: 0, padding: 0, display: "flex" }}>
                    <svg width="13" height="13" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M9.5 2.5l2 2-6.5 6.5H3v-2z" /></svg>
                  </button>
                </div>
              )}
              <div style={{ display: "flex", alignItems: "center", gap: 10, flexShrink: 0 }}>
                <button onClick={() => setViewFullscreen(f => !f)} title={viewFullscreen ? "Exit fullscreen" : "Fullscreen"} style={{ display: "flex", alignItems: "center", gap: 5, padding: "6px 12px", background: isDark ? col.primary + "22" : col.light, color: col.primary, border: "none", borderRadius: 8, cursor: "pointer", fontSize: 12, fontWeight: 600 }}>
                  {viewFullscreen ? (
                    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M6 2v3a1 1 0 0 1-1 1H2M10 2v3a1 1 0 0 0 1 1h3M6 14v-3a1 1 0 0 0-1-1H2M10 14v-3a1 1 0 0 1 1-1h3" /></svg>
                  ) : (
                    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M2 5V2h3M11 2h3v3M14 11v3h-3M5 14H2v-3" /></svg>
                  )}
                  {viewFullscreen ? "Exit fullscreen" : "Fullscreen"}
                </button>
                {/* Already local (added as an in-browser object URL) — this just saves a copy, it doesn't fetch anything again. */}
                <a href={viewFile.url} download={viewFile.name} title="Download a copy" style={{ display: "flex", alignItems: "center", gap: 5, color: col.primary, fontSize: 12, fontWeight: 600, textDecoration: "none" }}>
                  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M8 2v8M4.5 7L8 10.5 11.5 7M3 13h10" /></svg>
                  Download
                </a>
                <button onClick={() => setViewFile(null)} style={{ background: "none", border: "none", cursor: "pointer", fontSize: 20, color: T.textMuted, lineHeight: 1 }}>×</button>
              </div>
            </div>
            <div style={viewFullscreen ? { padding: "0 24px 24px", maxWidth: fileKind(viewFile).label === "PDF" ? "none" : 900, margin: "0 auto" } : {}}>
            {(() => {
              const kind = fileKind(viewFile);
              const isImage = kind.image;
              const isVideo = kind.video;
              const isAudio = kind.audio;
              const isPdf = kind.label === "PDF";
              const isTextPreview = !isImage && !isVideo && !isAudio && !isPdf && !viewFileLoading && !!viewFileText;
              const noPreview = !isImage && !isVideo && !isAudio && !isPdf && !viewFileLoading && !viewFileText;
              const annotatable = isImage || isPdf || isTextPreview || noPreview;
              return (
                <>
                  {annotatable && (
                    <div style={{ position: "sticky", top: 0, zIndex: 10, background: isDark ? "#1c2433" : T.surface, paddingTop: 4, paddingBottom: 4 }}>
                    <div style={{ display: "flex", gap: 10, alignItems: "center", marginBottom: 6, flexWrap: "wrap" }}>
                      <div style={{ display: "flex", gap: 2, background: T.surface2, borderRadius: 8, padding: 2 }}>
                        {[
                          { id: "select", title: "Select — click a mark to star/note/delete/ask AI, or drag to box a new region and ask AI about it", icon: <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><path d="M3 2l10 6-4.2 1.1L11 13l-1.8 1-2.2-3.9L4 12z" /></svg> },
                          { id: "highlight", title: "Highlight — drag like a marker", icon: <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M10 2l4 4-7 7-4.5 1.5L4 10z" /><path d="M2.5 13.5L4 12" /></svg> },
                          ...(isTextPreview ? [] : [
                            { id: "pin", title: "Note pin — click to drop a note", icon: <StarIcon filled color="currentColor" size={13} /> },
                            { id: "draw", title: "Draw — freehand pen", icon: <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M11 2.5l2.5 2.5-8 8-3 .5.5-3z" /></svg> },
                            { id: "text", title: "Text box — click to type directly on the page", icon: <span style={{ fontSize: 12, fontWeight: 800, lineHeight: 1 }}>T</span> },
                          ]),
                        ].map(t => (
                          <button key={t.id} onClick={() => setMarkTool(t.id)} title={t.title} style={{ width: 28, height: 28, display: "flex", alignItems: "center", justifyContent: "center", borderRadius: 6, border: "none", cursor: "pointer", background: markTool === t.id ? col.primary : "transparent", color: markTool === t.id ? "#fff" : T.textMuted }}>
                            {t.icon}
                          </button>
                        ))}
                      </div>
                      <div data-menu-root style={{ display: "flex", gap: 3, position: "relative", alignItems: "center" }}>
                        {MARK_COLORS.map(c => (
                          <button key={c} onClick={() => setMarkColor(c)} title={markColorLabels[c] || "Color"} style={{ width: 16, height: 16, borderRadius: "50%", background: c, border: markColor === c ? `2px solid ${T.text}` : "1px solid transparent", cursor: "pointer", padding: 0 }} />
                        ))}
                        <button onClick={() => setEditingColorCode(o => !o)} title="Color code — see or edit what each color means" style={{ width: 18, height: 18, borderRadius: 5, background: "none", border: "none", cursor: "pointer", color: T.textMuted, display: "flex", alignItems: "center", justifyContent: "center", marginLeft: 2 }}>
                          <svg width="12" height="12" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M9.5 2.5l2 2-6.5 6.5H3v-2z" /></svg>
                        </button>
                        {editingColorCode && (
                          <div onClick={e => e.stopPropagation()} style={{ position: "absolute", left: 0, top: "calc(100% + 6px)", zIndex: 25, background: isDark ? "#1c2433" : T.surface, border: `1px solid ${T.border}`, borderRadius: 10, boxShadow: "var(--sh-lg)", padding: 10, width: 200 }}>
                            <div style={{ fontSize: 11, fontWeight: 700, color: T.textMuted, marginBottom: 8 }}>Color code — master key</div>
                            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                              {MARK_COLORS.map(c => (
                                <div key={c} style={{ display: "flex", alignItems: "center", gap: 6 }}>
                                  <span style={{ width: 14, height: 14, borderRadius: "50%", background: c, flexShrink: 0 }} />
                                  <input
                                    value={markColorLabels[c] || ""}
                                    onChange={e => setMarkColorLabels(prev => ({ ...prev, [c]: e.target.value }))}
                                    placeholder="What does this mean?"
                                    style={{ flex: 1, minWidth: 0, fontSize: 12, border: `1px solid ${T.border}`, borderRadius: 6, padding: "4px 6px", background: T.inputBg, color: T.inputColor, outline: "none" }}
                                  />
                                </div>
                              ))}
                            </div>
                            <button onClick={() => setEditingColorCode(false)} style={{ marginTop: 8, width: "100%", background: col.primary + "22", color: col.primary, border: "none", borderRadius: 6, padding: "5px 0", fontSize: 11, fontWeight: 700, cursor: "pointer" }}>Done</button>
                          </div>
                        )}
                      </div>
                      {(markTool === "highlight" || markTool === "draw") && (() => {
                        const presets = markTool === "highlight" ? [8, 14, 22] : [1.5, 2.4, 4];
                        const current = markTool === "highlight" ? highlightWidth : drawWidth;
                        const setCurrent = markTool === "highlight" ? setHighlightWidth : setDrawWidth;
                        const maxDot = markTool === "highlight" ? 22 : 14;
                        return (
                          <div data-menu-root style={{ position: "relative" }}>
                            <button onClick={() => setPickingThickness(o => !o)} title="Thickness" style={{ width: 28, height: 28, borderRadius: 6, border: "none", background: T.surface2, cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center" }}>
                              <span style={{ width: Math.min(current, 14), height: Math.min(current, 14), borderRadius: "50%", background: col.primary }} />
                            </button>
                            {pickingThickness && (
                              <div onClick={e => e.stopPropagation()} style={{ position: "absolute", left: 0, top: "calc(100% + 6px)", zIndex: 25, background: isDark ? "#1c2433" : T.surface, border: `1px solid ${T.border}`, borderRadius: 10, boxShadow: "var(--sh-lg)", padding: 12, display: "flex", gap: 14, alignItems: "flex-end" }}>
                                {presets.map((w, i) => (
                                  <button key={w} onClick={() => { setCurrent(w); setPickingThickness(false); }} title={["Thin", "Medium", "Thick"][i]}
                                    style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 6, background: "none", border: "none", cursor: "pointer", padding: 0 }}>
                                    <div style={{ width: maxDot + 8, height: maxDot + 8, display: "flex", alignItems: "center", justifyContent: "center", borderRadius: 8, background: current === w ? (isDark ? col.primary + "33" : col.light) : "transparent" }}>
                                      <span style={{ width: w, height: w, borderRadius: "50%", background: current === w ? col.primary : T.textMuted }} />
                                    </div>
                                    <span style={{ fontSize: 10, color: current === w ? col.primary : T.textMuted, fontWeight: current === w ? 700 : 500 }}>{["Thin", "Medium", "Thick"][i]}</span>
                                  </button>
                                ))}
                              </div>
                            )}
                          </div>
                        );
                      })()}
                      <div style={{ display: "flex", gap: 2, marginLeft: "auto" }}>
                        <button onClick={undoMark} disabled={!marks.length} title="Undo last mark" style={{ width: 26, height: 26, display: "flex", alignItems: "center", justifyContent: "center", borderRadius: 6, border: "none", background: "none", cursor: marks.length ? "pointer" : "default", color: T.textMuted, opacity: marks.length ? 1 : 0.35 }}>
                          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M4 4v4h4" /><path d="M4.5 8a5.5 5.5 0 1 1 1.3 5.6" /></svg>
                        </button>
                        <button onClick={clearMarks} disabled={!marks.length} title="Clear all marks" style={{ width: 26, height: 26, display: "flex", alignItems: "center", justifyContent: "center", borderRadius: 6, border: "none", background: "none", cursor: marks.length ? "pointer" : "default", color: marks.length ? "#ef4444" : T.textMuted, opacity: marks.length ? 1 : 0.35 }}>
                          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M3 5h10M6.5 5V3.5h3V5M4.5 5l.5 8h6l.5-8" /></svg>
                        </button>
                      </div>
                    </div>
                    {Object.values(markColorLabels).some(Boolean) && (
                      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", paddingBottom: 4 }}>
                        {MARK_COLORS.filter(c => markColorLabels[c]).map(c => (
                          <span key={c} style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 11, color: T.textMuted }}>
                            <span style={{ width: 8, height: 8, borderRadius: "50%", background: c, flexShrink: 0 }} />
                            {markColorLabels[c]}
                          </span>
                        ))}
                      </div>
                    )}
                    </div>
                  )}
                  {isImage && (
                    <MarkerLayer page={1} marks={marks} tool={markTool} color={markColor} thickness={markTool === "highlight" ? highlightWidth : drawWidth} onAdd={addMark} onUpdate={updateMark} onDelete={deleteMark} onAskAI={handleAskAIAboutMark} imageUrl={viewFile.url} T={T} col={col}>
                      <img src={viewFile.url} alt={viewFile.name} style={{ width: "100%", borderRadius: 8, display: "block" }} />
                    </MarkerLayer>
                  )}
                  {isVideo && (
                    <video src={viewFile.url} controls playsInline style={{ width: "100%", maxHeight: "70vh", borderRadius: 8, display: "block", background: "#000" }} />
                  )}
                  {isAudio && (
                    <audio src={viewFile.url} controls style={{ width: "100%", display: "block" }} />
                  )}
                  {isPdf && (
                    <PdfAnnotator file={viewFile} marks={marks} tool={markTool} color={markColor} thickness={markTool === "highlight" ? highlightWidth : drawWidth} onAdd={addMark} onUpdate={updateMark} onDelete={deleteMark} onAskAI={handleAskAIAboutMark} T={T} col={col} fullscreen={viewFullscreen} />
                  )}
                  {!isImage && !isPdf && viewFileLoading && (
                    <div style={{ padding: "30px 0", textAlign: "center", color: T.textMuted, fontSize: 13 }}>Reading this file<Dots /></div>
                  )}
                  {isTextPreview && (
                    <AnnotatableText text={viewFileText} marks={marks} tool={markTool} color={markColor} onAdd={addMark} onUpdate={updateMark} onDelete={deleteMark} onAskAI={handleAskAIAboutMark} T={T} col={col} />
                  )}
                  {noPreview && (
                    <MarkerLayer page={1} marks={marks} tool={markTool} color={markColor} thickness={markTool === "highlight" ? highlightWidth : drawWidth} onAdd={addMark} onUpdate={updateMark} onDelete={deleteMark} onAskAI={handleAskAIAboutMark} T={T} col={col}>
                      <div style={{ background: T.surface2, borderRadius: 8, minHeight: 200, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 10, padding: 24 }}>
                        <div style={{ fontSize: 10, fontWeight: 800, letterSpacing: "0.04em", color: "#fff", background: kind.color, borderRadius: 8, padding: "6px 10px" }}>{kind.label}</div>
                        <div style={{ fontSize: 12.5, color: T.textMuted, textAlign: "center", lineHeight: 1.5 }}>
                          No inline preview for this file type — use Download above to open the original.<br />You can still mark up and annotate it here.
                        </div>
                      </div>
                    </MarkerLayer>
                  )}
                  {marks.length > 0 && (
                    <div style={{ marginBottom: 14 }}>
                      <div style={{ fontSize: 12, fontWeight: 700, color: T.textMuted, marginBottom: 6 }}>Marks ({marks.length})</div>
                      <div style={{ display: "flex", flexDirection: "column", gap: 4, maxHeight: 130, overflowY: "auto" }}>
                        {marks.map(m => (
                          <div key={m.id} style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12, padding: "5px 9px", borderRadius: 7, background: T.surface2 }}>
                            <span title={markColorLabels[m.color] || ""} style={{ width: 8, height: 8, borderRadius: "50%", background: m.color, flexShrink: 0 }} />
                            <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: T.text }}>
                              {markColorLabels[m.color] ? `${markColorLabels[m.color]} — ` : ""}
                              {m.note || (m.kind === "text" ? "Highlighted text" : m.kind === "pin" ? "Note pin" : m.kind === "draw" ? "Drawing" : "Highlight")}
                              {m.page > 1 ? ` — p.${m.page}` : ""}
                            </span>
                            <button onClick={() => updateMark(m.id, { starred: !m.starred })} title="Star" style={{ background: "none", border: "none", cursor: "pointer", padding: 0, display: "flex", color: m.starred ? "#f59e0b" : T.textMuted }}>
                              <StarIcon filled={m.starred} color={m.starred ? "#f59e0b" : T.textMuted} size={13} />
                            </button>
                            <button onClick={() => deleteMark(m.id)} style={{ background: "none", border: "none", cursor: "pointer", color: "#ef4444", fontSize: 14, lineHeight: 1 }}>×</button>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </>
              );
            })()}
            <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 6, color: T.text }}>Overall notes</div>
            <textarea value={annotation} onChange={e => setAnnotation(e.target.value)} placeholder="Add notes about this file..." style={{ width: "100%", height: 80, padding: 10, borderRadius: 8, border: `1px solid ${T.border}`, fontSize: 13, resize: "none", background: T.inputBg, color: T.inputColor }} />
            <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
              <Btn col={col} onClick={() => { setBinFiles(prev => prev.map(f => f.id === viewFile.id ? { ...f, annotation, marks } : f)); setViewFile(null); addNotification("Annotations saved!"); }} style={{ flex: 1 }}>Save</Btn>
              {openFileInTutor && (
                <Btn col={col} variant="ghost" onClick={() => { setBinFiles(prev => prev.map(f => f.id === viewFile.id ? { ...f, annotation, marks } : f)); openFileInTutor(viewFile.id); setViewFile(null); }} style={{ flex: 1 }}>Ask Tutor</Btn>
              )}
            </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// ============================================================
// CALENDAR PAGE
// ============================================================
// U.S. federal holidays for a given year. Some fall on a fixed date; others are defined as
// the "nth weekday of a month" (e.g. Thanksgiving = 4th Thursday of November), which needs
// a small date calculation rather than a literal date.
function getHolidays(year) {
  const nthWeekday = (y, month, weekday, n) => {
    const firstWeekday = new Date(y, month, 1).getDay();
    const day = 1 + ((weekday - firstWeekday + 7) % 7) + (n - 1) * 7;
    return new Date(y, month, day);
  };
  const lastWeekday = (y, month, weekday) => {
    const last = new Date(y, month + 1, 0);
    const day = last.getDate() - ((last.getDay() - weekday + 7) % 7);
    return new Date(y, month, day);
  };
  const fmt = (d) => localDateStr(d);
  // Meeus/Jones/Butcher algorithm — Gregorian Easter Sunday.
  const easter = (y) => {
    const a = y % 19, b = Math.floor(y / 100), c = y % 100, d2 = Math.floor(b / 4), e = b % 4;
    const f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3);
    const h = (19 * a + b - d2 - g + 15) % 30;
    const i = Math.floor(c / 4), k = c % 4;
    const l = (32 + 2 * e + 2 * i - h - k) % 7;
    const m = Math.floor((a + 11 * h + 22 * l) / 451);
    const month = Math.floor((h + l - 7 * m + 114) / 31) - 1;
    const day = ((h + l - 7 * m + 114) % 31) + 1;
    return new Date(y, month, day);
  };
  const thanksgiving = nthWeekday(year, 10, 4, 4);
  const firstMonNov = nthWeekday(year, 10, 1, 1);
  const electionDay = new Date(firstMonNov.getFullYear(), firstMonNov.getMonth(), firstMonNov.getDate() + 1);
  return [
    { date: fmt(new Date(year, 0, 1)), name: "New Year's Day" },
    { date: fmt(new Date(year, 1, 2)), name: "Groundhog Day" },
    { date: fmt(new Date(year, 1, 14)), name: "Valentine's Day" },
    { date: fmt(nthWeekday(year, 0, 1, 3)), name: "MLK Jr. Day" },
    { date: fmt(nthWeekday(year, 1, 1, 3)), name: "Presidents' Day" },
    { date: fmt(new Date(year, 2, 17)), name: "St. Patrick's Day" },
    { date: fmt(new Date(year, 3, 1)), name: "April Fools' Day" },
    { date: fmt(easter(year)), name: "Easter Sunday" },
    { date: fmt(new Date(year, 3, 15)), name: "Tax Day" },
    { date: fmt(new Date(year, 4, 5)), name: "Cinco de Mayo" },
    { date: fmt(nthWeekday(year, 4, 0, 2)), name: "Mother's Day" },
    { date: fmt(lastWeekday(year, 4, 1)), name: "Memorial Day" },
    { date: fmt(new Date(year, 5, 14)), name: "Flag Day" },
    { date: fmt(new Date(year, 5, 19)), name: "Juneteenth" },
    { date: fmt(nthWeekday(year, 5, 0, 3)), name: "Father's Day" },
    { date: fmt(new Date(year, 6, 4)), name: "Independence Day" },
    { date: fmt(nthWeekday(year, 8, 1, 1)), name: "Labor Day" },
    { date: fmt(nthWeekday(year, 9, 1, 2)), name: "Columbus Day" },
    { date: fmt(new Date(year, 9, 31)), name: "Halloween" },
    { date: fmt(new Date(year, 10, 11)), name: "Veterans Day" },
    { date: fmt(electionDay), name: "Election Day" },
    { date: fmt(thanksgiving), name: "Thanksgiving" },
    { date: fmt(new Date(thanksgiving.getFullYear(), thanksgiving.getMonth(), thanksgiving.getDate() + 1)), name: "Black Friday" },
    { date: fmt(new Date(year, 11, 25)), name: "Christmas Day" },
    { date: fmt(new Date(year, 11, 31)), name: "New Year's Eve" },
  ];
}

// Every calendar day a multi-day event (e.g. a week-long vacation) touches, start through end
// inclusive — used to fan a single event out across every day it spans instead of only its
// start date.
function datesInRange(startStr, endStr) {
  const out = [];
  const d = new Date(startStr + "T00:00:00");
  const end = new Date(endStr + "T00:00:00");
  while (d <= end) { out.push(localDateStr(d)); d.setDate(d.getDate() + 1); }
  return out;
}

function CalendarPage({ testEvents, setTestEvents, sets, col, isDark, T, earnBadge, addNotification, addXP, trackEvent, focusDate, clearFocusDate }) {
  const minimal = useContext(MinimalModeContext);
  const [currentDate, setCurrentDate] = useState(new Date());
  const [showAdd, setShowAdd] = useState(false);
  const [newEvent, setNewEvent] = useState({ id: null, title: "", date: "", endDate: "", description: "", color: "#60a5fa", type: "test", customType: "" });
  const [dayView, setDayView] = useState(null); // dateStr whose "Day" detail modal is open
  const [selectedEvent, setSelectedEvent] = useState(null);
  const [plan, setPlan] = useState("");
  const [loadingPlan, setLoadingPlan] = useState(false);
  const [confirmId, setConfirmId] = useState(null);   // overdue event pending removal
  // Insert File: a tiny action sheet (Take a Picture / Insert a File / Photo Library) that reads
  // whatever's uploaded (a syllabus, itinerary, screenshot of a schedule) and files every dated
  // item it finds straight onto the right day, instead of typing each one in by hand.
  const [showInsertMenu, setShowInsertMenu] = useState(false);
  const [importing, setImporting] = useState(false);
  const fileInputRef = useRef(null);
  const photoInputRef = useRef(null);
  const cameraInputRef = useRef(null);
  const folderInputRef = useRef(null);
  const canUseNativeCamera = useCanUseNativeCamera();
  const [showCamera, setShowCamera] = useState(false);
  const [pressedDay, setPressedDay] = useState(null);
  const fileOrFolderPress = useFileOrFolderPress(
    () => { setShowInsertMenu(false); fileInputRef.current?.click(); },
    () => { setShowInsertMenu(false); folderInputRef.current?.click(); },
  );

  const year = currentDate.getFullYear(), month = currentDate.getMonth();
  const firstDay = new Date(year, month, 1).getDay();
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const monthName = currentDate.toLocaleString("default", { month: "long" });

  // A multi-day event (endDate set, e.g. a week-long vacation) shows up on EVERY day it spans,
  // not just its start date — so it appears on the month grid and in the day view for any day
  // in range, the same as a real all-day event on any other calendar.
  const eventsMap = {};
  testEvents.forEach(e => {
    const span = e.endDate && e.endDate > e.date ? datesInRange(e.date, e.endDate) : [e.date];
    span.forEach(d => { eventsMap[d] = [...(eventsMap[d] || []), e]; });
  });
  const holidayMap = {};
  getHolidays(year).forEach(h => { holidayMap[h.date] = h.name; });

  const blankEvent = { id: null, title: "", date: "", endDate: "", description: "", color: "#60a5fa", type: "test", customType: "" };
  const startAddEvent = (dateStr) => { setNewEvent({ ...blankEvent, date: dateStr }); setShowAdd(true); };
  const startEditEvent = (event) => {
    setNewEvent({
      id: event.id, title: event.title, date: event.date, endDate: event.endDate || "", description: event.description || "", color: event.color,
      type: ["test", "quiz", "exam", "final", "assignment", "homework", "project", "presentation", "essay/paper", "lab", "study session", "interview", "appointment", "meeting", "practice", "game/match", "rehearsal", "trip", "vacation", "sick day", "holiday", "birthday", "deadline", "out"].includes(event.type) ? event.type : "other",
      customType: ["test", "quiz", "exam", "final", "assignment", "homework", "project", "presentation", "essay/paper", "lab", "study session", "interview", "appointment", "meeting", "practice", "game/match", "rehearsal", "trip", "vacation", "sick day", "holiday", "birthday", "deadline", "out"].includes(event.type) ? "" : event.type,
    });
    setShowAdd(true);
  };
  const saveEvent = () => {
    if (!newEvent.title || !newEvent.date) return;
    const type = newEvent.type === "other" ? (newEvent.customType.trim() || "other") : newEvent.type;
    // Only a real end date AFTER the start date counts as a span — an end date equal to (or
    // before) the start is just a single-day event, so drop it rather than store a no-op range.
    const endDate = newEvent.endDate && newEvent.endDate > newEvent.date ? newEvent.endDate : "";
    if (newEvent.id) {
      setTestEvents(prev => prev.map(x => x.id === newEvent.id ? { ...x, title: newEvent.title, date: newEvent.date, endDate, description: newEvent.description, color: newEvent.color, type } : x));
      addNotification(`${newEvent.title} updated`);
    } else {
      setTestEvents(prev => [...prev, { title: newEvent.title, date: newEvent.date, endDate, description: newEvent.description, color: newEvent.color, type, id: "e" + Date.now() }]);
      if (testEvents.length >= 4) earnBadge("b11"); // Planner — 5 events (this is the 5th once added)
      addNotification(`${newEvent.title} added to calendar!`);
    }
    setShowAdd(false); setNewEvent(blankEvent);
  };

  const EVENT_TYPES = ["test", "quiz", "exam", "final", "assignment", "homework", "project", "presentation", "essay/paper", "lab", "study session", "interview", "appointment", "meeting", "practice", "game/match", "rehearsal", "trip", "vacation", "sick day", "holiday", "birthday", "deadline", "out"];
  const IMPORT_COLORS = ["#60a5fa", "#4ade80", "#f97316", "#c084fc", "#fb7185", "#34d399"];
  const todayStrForImport = localDateStr();
  const todayWeekdayForImport = new Date().toLocaleDateString("en-US", { weekday: "long" });
  // A ready-made lookup table for every weekday NAME the material might reference (bare, no
  // date number — "due Friday," a page just headed "Monday") for the next two weeks, so the
  // model looks the date up instead of computing it. Counting forward/backward from a date to
  // find "which day is Friday" is exactly the kind of date arithmetic models get wrong under
  // pressure — this was observed live: given "today is Thursday 9/3," a page headed "Monday"
  // with something "due Friday" was resolved to a Tuesday and a Saturday, both a day off. A
  // literal table removes the arithmetic step entirely.
  const upcomingWeekdaysForImport = Array.from({ length: 14 }, (_, i) => {
    const d = new Date(); d.setDate(d.getDate() + i);
    return `${d.toLocaleDateString("en-US", { weekday: "long" })} ${localDateStr(d)}`;
  }).join(", ");
  // One AI call reads whatever was uploaded (a syllabus, itinerary, screenshot of a planner
  // page) and pulls out every dated item as a real calendar event, instead of the student
  // having to type each one in by hand.
  const importEventsFromFile = async (file) => {
    setImporting(true);
    try {
      const kind = fileKind(file);
      const schema = `You extract calendar events from a student's uploaded material (a syllabus, itinerary, schedule, planner page, screenshot, etc.). Find every item tied to a specific day — tests, assignments due, trips, appointments, deadlines, meetings, holidays, anything dated. If a photo or scanned page looks rotated or sideways, mentally reorient it and read it correctly anyway — never return no events just because of its orientation.

If the material is organized by SUBJECT or CLASS (a class schedule, weekly planner, or agenda listing Math, Science, English, etc., each with something due or happening on a given day): create exactly ONE event per subject per date, never more than one, even if that subject has several things listed for the same day (a test AND reading pages, for example). Set "title" to JUST the subject/class name (e.g. "Math" — never "Math Test", "Math Homework", or any other suffix on the title). Everything about what's actually due or happening — a test, quiz, project, reading, page numbers, or genuinely-homework — goes in "description" instead, even for something that isn't literally homework. If that subject has more than one thing listed for that same day, combine all of them into that one event's description (e.g. "Test on ch. 4; bring calculator") rather than creating a second event for it.

For anything NOT organized by subject — a trip, a standalone appointment, a deadline, a holiday — title is a short label of the item itself, same as always.

Keep "description" short and specific to that ONE dated item only — a brief note in your own words about what it actually covers (the topic, chapters, or skills), never a verbatim paste of a whole page or day's worth of surrounding material. This matters most for something like a running class journal/log, where a single day's entry can casually mention two or more DIFFERENT future test dates in passing (e.g. today's entry says "reminder: protists test 9/6, arthropods test 9/17") — that still means two separate events, one on 9/6 titled about protists and one on 9/17 titled about arthropods, each with its OWN short description of just that test's topic. Never copy today's entire entry, or the same block of text, into both events' descriptions just because that's where you happened to read about them — each event only gets what's actually relevant to it. If the same material (or a re-scanned photo of the same page) repeats a fact you already have, don't restate it again inside a description — merge in only what's genuinely new, don't pad it with a repeat of what's already there.

The DUE date always wins over the page/section it's written on. A planner page, agenda, or schedule is very often organized by the day something was ASSIGNED or written down, not the day it's due — e.g. an entry sitting under "Monday 9/1" that itself says "Spanish HW due 9/16" belongs on the calendar on 9/16, not 9/1, because 9/16 is when it's actually due. Whenever an item states its own explicit date anywhere in its text (a due date, a test date, a "by ___" date) that's different from the date of the page, section, or day it's listed under, always use that item's own stated date for "date" — never the surrounding page/section date. Only fall back to the page's own date when the item genuinely states no date of its own.

Resolving dates: today is ${todayWeekdayForImport}, ${todayStrForImport}. For a bare weekday NAME with no date number attached ("due Friday," a page just headed "Monday," "the following Tuesday") — do NOT calculate the date yourself; look it up in this table of the next two weeks instead, which already has today marked: ${upcomingWeekdaysForImport}. Match the exact weekday name to its date in that list — the nearest/soonest occurrence, unless the material is clearly about a past week (then use the most recent one instead). For a date with an actual month/day like "March 5" and no year given, use ${new Date().getFullYear()} — or ${new Date().getFullYear() + 1} if that month/day has already passed this year — never an earlier year than that; a school schedule is never referring to some past year like ${new Date().getFullYear() - 3}.

For each event return an object: {"title": short label (see above), "date": the actual calendar date in YYYY-MM-DD, resolved per "Resolving dates" above (but if a date is instead described relative to ANOTHER dated item in this same material — "test 2 days after the review session," "due the following Monday," "quiz the week after" — resolve it relative to THAT other item's actual resolved date instead, not to today), "endDate": YYYY-MM-DD only if it genuinely spans multiple days (e.g. a vacation), otherwise "", "description": the task/detail described above, or any other extra detail actually in the source (room, what to bring, chapters covered), or "" if there's genuinely nothing more, "type": the closest match from [${EVENT_TYPES.join(", ")}], or a short one-or-two-word type of your own if truly nothing fits}. ` + NO_HALLUCINATION_RULE + ` Return ONLY a JSON array of these objects, no markdown, no extra text. If the material genuinely has no dated events in it, return [].`;
      let events = [];
      const tooLarge = mediaTooLargeReason(file, kind);
      if (tooLarge) { addNotification(tooLarge); setImporting(false); return; }
      if (isMediaKind(kind)) {
        const { base64, mediaType } = kind.image ? await resizeImageForAI(file) : { base64: await fileToDataUrl(file).then(d => d.split(",")[1]), mediaType: file.type };
        const resp = await fetch(AI_ENDPOINT, {
          method: "POST", headers: await aiHeaders(),
          body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 2000, system: schema,
            messages: [{ role: "user", content: [{ type: kind.image ? "image" : "media", source: { type: "base64", media_type: mediaType, data: base64 } }, { type: "text", text: "Extract every dated event from this." }] }] }),
        });
        const data = await resp.json();
        if (!resp.ok) throw new Error(data?.error?.message || "extraction failed");
        events = parseAiJson(data.content?.[0]?.text || "");
      } else {
        const unsupported = unsupportedFormatReason(file);
        if (unsupported) { addNotification(unsupported); setImporting(false); return; }
        let text = (await extractFileText(file) || "").trim();
        if (!text && (fileKind(file).label === "PDF")) {
          const images = await scannedPdfPageImages(file);
          if (images.length) {
            const blocks = images.map(img => ({ type: "image", source: { type: "base64", media_type: "image/png", data: img } }));
            const resp = await fetch(AI_ENDPOINT, {
              method: "POST", headers: await aiHeaders(),
              body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 2000, system: schema,
                messages: [{ role: "user", content: [...blocks, { type: "text", text: "Extract every dated event from these scanned pages." }] }] }),
            });
            const data = await resp.json();
            if (!resp.ok) throw new Error(data?.error?.message || "extraction failed");
            events = parseAiJson(data.content?.[0]?.text || "");
          }
        } else if (text) {
          events = parseAiJson(await callAI(schema, `Extract every dated event from this material:\n\n${text}`, 2000));
        }
      }
      if (!Array.isArray(events) || !events.length) { addNotification(`Couldn't find any dated events in "${file.name}".`); setImporting(false); return; }
      // Safety net on top of the prompt above: fold multiple entries for the same subject on
      // the same date into one event instead of creating duplicates, in case the model still
      // split a subject's day (e.g. "Test" and "Homework" rows) into separate objects.
      const merged = [];
      const mergedIndex = new Map(); // "title|date" -> index in merged
      for (const e of events) {
        if (!e || !e.title || !e.date) continue;
        const key = String(e.title).trim().toLowerCase() + "|" + e.date;
        const existingIdx = mergedIndex.get(key);
        if (existingIdx === undefined) {
          mergedIndex.set(key, merged.length);
          merged.push({ ...e });
        } else {
          const existing = merged[existingIdx];
          const extra = e.description ? String(e.description).trim() : "";
          // Re-scanning the same (or an overlapping) page is common — a plain "!==" only ever
          // caught an exact repeat, so a re-scan whose wording drifted even slightly (or that
          // simply restated a fact already folded in) still got appended, padding the
          // description with the same information twice. A containment check catches both a
          // dead-exact repeat and a near-repeat that's already a substring of what's there.
          const already = existing.description && extra && existing.description.toLowerCase().includes(extra.toLowerCase());
          if (extra && !already) existing.description = existing.description ? `${existing.description}; ${extra}` : extra;
          if (!existing.endDate && e.endDate) existing.endDate = e.endDate;
          if ((!existing.type || existing.type === "other") && e.type && e.type !== "other") existing.type = e.type;
        }
      }
      events = merged;
      const stamp = Date.now();
      const created = events
        .filter(e => e && e.title && e.date)
        .map((e, i) => ({
          id: "e" + stamp + i,
          title: String(e.title).trim(),
          date: e.date,
          endDate: e.endDate && e.endDate > e.date ? e.endDate : "",
          description: e.description ? String(e.description).trim() : "",
          color: IMPORT_COLORS[i % IMPORT_COLORS.length],
          type: EVENT_TYPES.includes(e.type) ? e.type : (e.type || "other"),
        }));
      if (!created.length) { addNotification(`Couldn't find any dated events in "${file.name}".`); setImporting(false); return; }
      // Re-importing an updated version of the SAME schedule (a test's date moved by a day or
      // two) should correct the existing event, not pile up a duplicate — but this must stay
      // narrow. It was originally 21 days, which turned out to actively destroy data: two
      // DIFFERENT weeks' planner pages (a completely normal thing to import one after another)
      // both have a "Math" entry a week apart, and the second import was silently overwriting —
      // not adding — the first week's real, distinct event because "Math" 7 days later still
      // fell inside a 21-day window. 3 days only catches "the actual same due date, corrected,"
      // and lets two genuinely different weeks' same-subject events both survive as they should.
      const NEARBY_DAYS = 3;
      let addedCount = 0, updatedCount = 0;
      setTestEvents(prev => {
        // Only ever match against events that existed BEFORE this import — two different
        // subjects/dates freshly extracted from the very same file (e.g. a "Math" review
        // session and a separate later "Math" test in the same schedule) must never match
        // each other here, only a prior import's stale entry.
        const priorCount = prev.length;
        const next = [...prev];
        const consumed = new Set(); // prior indices already claimed by an earlier item in THIS batch
        for (const c of created) {
          const newDateMs = new Date(c.date + "T00:00:00").getTime();
          // Closest matching prior event wins (not just the first one found in array order) —
          // otherwise re-importing a file with two same-titled events on nearby dates (a review
          // session, then a test a couple days later) could snap the second one onto the
          // nearest EXISTING entry instead of its own actual match. Once a prior slot is
          // claimed it's out of the running for the rest of this batch, so two new entries can
          // never both fight over updating that same one.
          let idx = -1, bestDiff = Infinity;
          for (let i = 0; i < priorCount; i++) {
            if (consumed.has(i)) continue;
            const e = next[i];
            if (e.title.trim().toLowerCase() !== c.title.trim().toLowerCase()) continue;
            const diff = Math.abs(new Date(e.date + "T00:00:00").getTime() - newDateMs);
            if (diff <= NEARBY_DAYS * 86400000 && diff < bestDiff) { idx = i; bestDiff = diff; }
          }
          if (idx !== -1) {
            next[idx] = { ...next[idx], date: c.date, endDate: c.endDate, description: c.description, type: c.type };
            consumed.add(idx);
            updatedCount++;
          } else {
            next.push(c);
            addedCount++;
          }
        }
        return next;
      });
      addXP && addXP(10 * addedCount);
      trackEvent && trackEvent("calendar_events_imported", { source: file.name, added: addedCount, updated: updatedCount });
      if (testEvents.length + addedCount >= 5) earnBadge && earnBadge("b11"); // Planner
      const parts = [];
      if (addedCount) parts.push(`added ${addedCount} event${addedCount === 1 ? "" : "s"}`);
      if (updatedCount) parts.push(`updated ${updatedCount} event${updatedCount === 1 ? "" : "s"} whose date had changed`);
      const summary = parts.join(" and ");
      addNotification(`${summary.charAt(0).toUpperCase()}${summary.slice(1)} on your calendar from "${file.name}".`);
    } catch {
      addNotification(`Couldn't read "${file.name}" — try a clearer photo or a different file.`);
    }
    setImporting(false);
  };
  const importEventsFromFiles = async (fileList) => {
    for (const file of Array.from(fileList || [])) await importEventsFromFile(file);
  };

  // Step 1: open the modal and ask how much time / what time of day, instead of
  // generating right away — a plan is only actually useful if it fits the time you have.
  const [planTime, setPlanTime] = useState({ amount: "", when: "" });
  // Reopening an event with an already-saved plan shows that plan directly instead of the
  // time-input form again — the whole point of saving one.
  const generatePlan = (event) => { setSelectedEvent(event); setPlan(event.plan || ""); setPlanTime({ amount: "", when: "" }); };
  const savePlan = () => {
    setTestEvents(prev => prev.map(e => e.id === selectedEvent.id ? { ...e, plan } : e));
    addNotification("Study plan saved — it'll be here next time you open this event.");
  };
  // Step 2: fired once the student fills in (or skips) the time fields.
  const runPlan = async () => {
    const event = selectedEvent;
    setLoadingPlan(true);
    const days = Math.ceil((new Date(event.date) - new Date()) / 86400000);
    try {
      // Ground the plan in the student's own material for this subject — without this, the AI
      // has nothing but a short title to go on, and every plan converges on the same generic
      // "review your notes, take a practice quiz" filler no matter what the event actually is.
      // But the description (when the student wrote one) is what they actually typed on
      // purpose — it has to win over a guessed subject match, not get silently overridden by
      // whatever study set happens to share a word with the title.
      const t = event.title.toLowerCase();
      const matchingSets = sets.filter(s => {
        const subj = (s.subject || "").toLowerCase(), title = s.title.toLowerCase();
        return (subj && (t.includes(subj) || subj.includes(t))) || t.includes(title) || title.includes(t);
      });
      const materialNote = matchingSets.length
        ? `The student also has these existing study sets that share a word with the event title: ${matchingSets.map(s => `"${s.title}" (${s.cards.length} cards): ${s.cards.slice(0, 15).map(c => c.term).join(", ")}`).join(" | ")} — use their real terms ONLY if they actually match what the description above says the plan is about. If the description points somewhere else entirely, ignore these sets completely and follow the description instead.`
        : `The student has no matching study set for this yet, so base the plan on the event's title/description only — don't invent specifics you don't have.`;
      const details = [
        event.description ? `The event's DESCRIPTION is: "${event.description}". This is what the student actually wrote on purpose — it is the definitive statement of what the plan is about, even if it has nothing to do with the event's title or any matched study set below. Never substitute a guessed "real" subject in its place.` : "",
        planTime.amount.trim() ? `They have ${planTime.amount.trim()} available, TOTAL — this is a hard constraint, not a suggestion. Scale the entire plan to actually fit inside it: if that's only a few minutes, the whole plan is ONE tiny concrete task, not a multi-step schedule padded out to look bigger.` : "",
        planTime.when.trim() ? `They'd prefer to study ${planTime.when.trim()} — schedule the plan's sessions around that.` : "",
      ].filter(Boolean).join(" ");
      const text = await callAI(
        "You create study plans for students that are genuinely useful to actually DO, not filler. Every single task must be a concrete action with a clear way to tell when it's done — NEVER a bare, passive instruction like \"review your notes\", \"look over the material\", \"study X\", \"focus on Y\", \"go over Z\", or \"stay focused\" with nothing else attached; those are not tasks, they're the absence of one. Instead, name the actual retrieval technique AND the actual content together: e.g. \"Close your notes and write out the definitions of mitochondria, osmosis, and photosynthesis from memory, then check what you got wrong\" or \"Make flashcards for the 8 terms below and drill them until you get each one right twice in a row\" or \"Explain the causes of WWI out loud in under 2 minutes with no notes, then check what you left out.\" Favor active recall, self-quizzing, teaching it out loud, and writing from memory over rereading — those are the techniques that actually work, re-reading is the one to avoid recommending. Every task has to be built from the REAL terms/topics given below, never generic subject-level advice a template could produce for any student. Two plans for two different subjects, or two different amounts of time, should never come out looking like the same template with the title swapped. If the student wrote a description, that description is what the plan is actually about — full stop — even if it doesn't match the event's title or looks nothing like a normal school subject. Never quietly swap in a more \"sensible\" or guessed subject instead of what they actually described. Return plain text only, no markdown headers or bullets — just clean paragraphs or numbered steps.",
        days <= 1
          ? `Create a crunch-mode study plan for a student who has "${event.title}" tomorrow. ${details} ${materialNote} Match the number and length of tasks to the time actually available — do not default to a full day's worth of hourly tasks if they don't have a full day.`
          : `Create a ${days}-day study plan for a student preparing for "${event.title}" in ${days} days. ${details} ${materialNote} Break it into daily tasks with time estimates that fit what they told you they have, naming real topics/terms from the material. Include advice on spaced repetition and what to do the night before.`
      );
      setPlan(text);
    } catch { setPlan("Could not generate plan — check your connection."); }
    setLoadingPlan(false);
  };

  const selStyle = { padding: "9px 12px", borderRadius: 9, border: `1px solid ${T.border}`, background: T.inputBg, color: T.inputColor, fontSize: 13 };
  const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const todayStr = localDateStr();
  const isCurrentMonth = new Date().getFullYear() === year && new Date().getMonth() === month;

  // Always opens the day's own detail view — add more events, edit/delete existing ones,
  // or generate a plan for any of them — instead of jumping straight into a plan for
  // whichever event happened to be first, with no way to add another or edit it.
  const openDay = (dateStr) => setDayView(dateStr);
  // Clicking an event elsewhere (the "All Events" list below, or a request handed in from
  // outside this page) should land on that event's actual day — flip the grid to its month
  // first, since the event's date may be in a month that isn't the one currently shown.
  const jumpToEvent = (dateStr) => {
    const d = new Date(dateStr + "T00:00:00");
    setCurrentDate(new Date(d.getFullYear(), d.getMonth(), 1));
    openDay(dateStr);
  };

  // A one-off request (e.g. from the Home page's "next test" card) to focus a specific
  // event's day as soon as this page mounts — consumed once, then cleared.
  useEffect(() => {
    if (!focusDate) return;
    jumpToEvent(focusDate);
    clearFocusDate && clearFocusDate();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusDate, clearFocusDate]);

  const navBtn = { width: 34, height: 34, borderRadius: "50%", background: T.surface, border: `1px solid ${T.border}`, cursor: "pointer", color: T.text, display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 };

  return (
    <div style={{ padding: 24, maxWidth: 1020, margin: "0 auto" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 20 }}>
        <div className={minimal ? "display-face" : ""} style={{ fontWeight: 700, fontSize: minimal ? 28 : 20, color: T.text }}>{minimal ? "Calendar" : "Study Calendar"}</div>
        <div style={{ display: "flex", gap: 8 }}>
          <Btn col={col} variant="secondary" onClick={() => setShowInsertMenu(true)} disabled={importing}>{importing ? <>Reading<Dots /></> : "File"}</Btn>
          <Btn col={col} onClick={() => startAddEvent(todayStr)}>+ Add Event</Btn>
        </div>
      </div>

      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 16 }}>
        <button onClick={() => setCurrentDate(new Date(year, month - 1, 1))} title="Previous month" style={navBtn}>
          <svg width="15" height="15" viewBox="0 0 15 15" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M9.5 2.5l-5 5 5 5" /></svg>
        </button>
        <div style={{ display: "flex", alignItems: "baseline", gap: 10 }}>
          <div style={{ fontWeight: 800, fontSize: 22, color: T.text }}>{monthName} {year}</div>
          {!isCurrentMonth && (
            <button onClick={() => setCurrentDate(new Date())} style={{ background: "none", border: "none", cursor: "pointer", color: col.primary, fontSize: 12, fontWeight: 700 }}>Today</button>
          )}
        </div>
        <button onClick={() => setCurrentDate(new Date(year, month + 1, 1))} title="Next month" style={navBtn}>
          <svg width="15" height="15" viewBox="0 0 15 15" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M5.5 2.5l5 5-5 5" /></svg>
        </button>
      </div>

      <div data-tour="calendar" className="card card-md" style={{ background: T.surface, borderRadius: 16, overflow: "hidden", marginBottom: 24 }}>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(7, 1fr)", borderBottom: `1px solid ${T.border}` }}>
          {days.map((d, i) => <div key={d} style={{ textAlign: "center", padding: "8px 4px", fontSize: 12, fontWeight: 700, color: T.textMuted, letterSpacing: "0.03em", borderLeft: i === 0 ? "none" : `1px solid ${T.border}` }}>{d}</div>)}
        </div>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(7, 1fr)" }}>
          {/* card-md's own border is deliberately transparent (a resting shadow, not an outline —
              see the .card-md rule), so this grid can't rely on the card's edge to close off its
              own outer boundary — every single cell (blank filler or real day) draws its own
              complete border on all four sides instead. Adjacent cells would then double up their
              shared edge into a 2px line, so every cell except the first in its row/column pulls
              in by 1px (negative margin) to land exactly on top of its neighbor's line — one crisp
              1px line at every boundary, and a guaranteed, always-drawn line around the outside. */}
          {Array.from({ length: firstDay }).map((_, i) => (
            <div key={"e" + i} style={{
              height: minimal ? 76 : 136, border: `1px solid ${T.border}`,
              marginLeft: i % 7 === 0 ? 0 : -1, marginTop: i < 7 ? 0 : -1,
            }} />
          ))}
          {Array.from({ length: daysInMonth }, (_, i) => {
            const day = i + 1;
            const dateStr = `${year}-${String(month + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
            const ev = eventsMap[dateStr] || [];
            const holiday = holidayMap[dateStr];
            const isToday = todayStr === dateStr;
            const flatPos = firstDay + i;
            const col0 = flatPos % 7;
            const isWeekend = col0 === 0 || col0 === 6;
            const isPressed = pressedDay === dateStr;
            return (
              <div
                key={day}
                onClick={() => openDay(dateStr)}
                onMouseDown={() => setPressedDay(dateStr)}
                onMouseUp={() => setPressedDay(null)}
                onMouseLeave={() => setPressedDay(null)}
                onTouchStart={() => setPressedDay(dateStr)}
                onTouchEnd={() => setPressedDay(null)}
                title={[holiday, ...ev.map(e => e.title)].filter(Boolean).join(", ") || "Click to add an event"}
                style={{
                  // A FIXED height (not minHeight) so every cell in the grid — busy or empty,
                  // any week — is the exact same size, sized to comfortably hold a day number
                  // plus 3 event chips plus a "+N more" line without ever having to grow. That
                  // uniformity is what keeps every row the same height instead of the row with
                  // the busiest day stretching taller than the rest.
                  padding: minimal ? "6px 4px" : "10px 6px", height: minimal ? 76 : 136, minWidth: 0, overflow: "hidden", cursor: "pointer",
                  border: `1px solid ${T.border}`,
                  marginLeft: col0 === 0 ? 0 : -1, marginTop: flatPos < 7 ? 0 : -1,
                  background: isToday ? (minimal ? T.surface2 : (isDark ? col.primary + "14" : col.light)) : (isWeekend ? (isDark ? "#ffffff08" : "#00000004") : "transparent"),
                  boxShadow: isPressed ? `inset 0 0 0 999px ${isDark ? "#ffffff14" : "#00000010"}` : "none",
                  transition: "background 0.15s, box-shadow 0.08s ease",
                  // A grid item's implicit min-width is "auto" — it won't shrink below the
                  // natural width of its content, so one long, unbroken event title used to
                  // force this whole column wider instead of actually being clipped by the
                  // ellipsis rule below. min-width: 0 lets it shrink to its real 1fr share.
                }}
              >
                <div style={{
                  width: minimal ? 24 : 28, height: minimal ? 24 : 28, borderRadius: "50%", display: "flex", alignItems: "center", justifyContent: "center",
                  margin: minimal ? "0 auto 4px" : "0 auto 6px", background: isToday ? col.primary : "transparent",
                  color: isToday ? "#fff" : T.text, fontWeight: isToday ? 800 : 500, fontSize: minimal ? 12 : 13,
                  boxShadow: isToday && !minimal ? "var(--sh-sm)" : "none",
                }}>{day}</div>
                {holiday && !minimal && (
                  <div style={{ fontSize: 9.5, color: col.primary, fontWeight: 600, textAlign: "center", fontStyle: "italic", marginBottom: 3, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{holiday}</div>
                )}
                {minimal ? (
                  ev.length > 0 && (
                    <div style={{ display: "flex", justifyContent: "center", gap: 3 }}>
                      {ev.slice(0, 4).map(e => <span key={e.id} style={{ width: 5, height: 5, borderRadius: "50%", background: col.primary, flexShrink: 0 }} />)}
                    </div>
                  )
                ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: 3, minWidth: 0 }}>
                  {ev.slice(0, 3).map(e => (
                    <div key={e.id} style={{ background: e.color, borderRadius: 5, fontSize: 10.5, fontWeight: 600, color: "#fff", padding: "2px 6px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0 }}>{e.title}</div>
                  ))}
                  {ev.length > 3 && <div style={{ fontSize: 10, color: T.textMuted, textAlign: "center" }}>+{ev.length - 3} more</div>}
                </div>
                )}
              </div>
            );
          })}
        </div>
      </div>

      <div style={{ fontWeight: 700, fontSize: 15, marginBottom: 12, color: T.text }}>All Events</div>
      {(() => {
        // Grouped by start date into a "June 29" subsection per day — only days that actually
        // have an event get a subsection, since these groups come straight from real event
        // dates rather than being generated for every day on the calendar.
        const sorted = [...testEvents].sort((a, b) => new Date(a.date) - new Date(b.date));
        const groups = [];
        sorted.forEach(e => {
          const g = groups[groups.length - 1];
          if (g && g.date === e.date) g.events.push(e);
          else groups.push({ date: e.date, events: [e] });
        });
        return groups.map(g => (
          <div key={g.date} style={{ marginBottom: 18 }}>
            <div style={{ fontSize: 11.5, fontWeight: 700, color: T.textMuted, marginBottom: 8, textTransform: "uppercase", letterSpacing: "0.05em" }}>
              {new Date(g.date + "T00:00:00").toLocaleDateString("default", { weekday: "long", month: "long", day: "numeric" })}
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              {g.events.map(e => {
                const daysLeft = Math.ceil((new Date(e.date) - new Date()) / 86400000);
                const overdue = daysLeft < 0;
                return (
                  <div key={e.id} className="card" onClick={() => jumpToEvent(e.date)} title="View on calendar" style={{ background: T.surface, borderLeft: `4px solid ${overdue ? "#94a3b8" : e.color}`, borderRadius: 12, padding: "14px 16px", display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, opacity: overdue ? 0.85 : 1, cursor: "pointer" }}>
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontWeight: 700, fontSize: 14, color: T.text }}>{e.title}</div>
                      <div style={{ fontSize: 12, color: T.textMuted, marginTop: 2, textTransform: "capitalize" }}>{e.date}{e.endDate ? ` → ${e.endDate}` : ""} — {e.type}</div>
                    </div>
                    {overdue ? (
                      confirmId === e.id ? (
                        <div onClick={ev => ev.stopPropagation()} style={{ display: "flex", gap: 6, alignItems: "center", flexShrink: 0 }}>
                          <span style={{ fontSize: 11, color: T.textMuted }}>Remove?</span>
                          <button onClick={() => { setTestEvents(prev => prev.filter(x => x.id !== e.id)); setConfirmId(null); addNotification("Removed from your calendar"); }} style={{ padding: "5px 12px", background: "#ef4444", color: "#fff", border: "none", borderRadius: 8, cursor: "pointer", fontSize: 11, fontWeight: 700 }}>Remove</button>
                          <button onClick={() => setConfirmId(null)} style={{ padding: "5px 10px", background: "transparent", color: T.textMuted, border: `1px solid ${T.border}`, borderRadius: 8, cursor: "pointer", fontSize: 11 }}>Keep</button>
                        </div>
                      ) : (
                        <button onClick={ev => { ev.stopPropagation(); setConfirmId(e.id); }} title="Click to remove from calendar" style={{ display: "flex", alignItems: "center", gap: 6, padding: "5px 12px", background: isDark ? "#ef444422" : "#fef2f2", color: "#ef4444", border: "none", borderRadius: 20, cursor: "pointer", fontSize: 12, fontWeight: 700, flexShrink: 0 }}>
                          Overdue
                          <svg width="12" height="12" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round"><path d="M3 3l6 6M9 3l-6 6" /></svg>
                        </button>
                      )
                    ) : (
                      <div style={{ display: "flex", gap: 8, alignItems: "center", flexShrink: 0 }}>
                        <div style={{ fontSize: 13, fontWeight: 700, color: daysLeft <= 1 ? "#ef4444" : daysLeft <= 3 ? "#f97316" : T.textMuted }}>{daysLeft === 0 ? "Today" : `${daysLeft}d`}</div>
                        <button onClick={ev => { ev.stopPropagation(); generatePlan(e); }} style={{ padding: "5px 10px", background: isDark ? col.primary + "22" : col.light, color: col.primary, border: "none", borderRadius: 6, cursor: "pointer", fontSize: 11, fontWeight: 600 }}>{e.plan ? "View Plan" : "Plan"}</button>
                        <button onClick={ev => { ev.stopPropagation(); setTestEvents(prev => prev.filter(x => x.id !== e.id)); }} style={{ background: "none", border: "none", cursor: "pointer", color: "#ef4444", fontSize: 14 }}>×</button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        ));
      })()}

      {showAdd && (
        <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.6)", zIndex: 300, display: "flex", alignItems: "center", justifyContent: "center", padding: 20 }}>
          <div style={{ background: isDark ? (minimal ? "#232323" : "#1c2433") : T.surface, borderRadius: 16, padding: 24, maxWidth: 400, width: "100%", border: `1px solid ${T.border}` }}>
            <div style={{ fontWeight: 700, fontSize: 16, marginBottom: 14, color: T.text }}>{newEvent.id ? "Edit Event" : "Add Event"}</div>
            <Input T={T} value={newEvent.title} onChange={e => setNewEvent(p => ({ ...p, title: e.target.value }))} placeholder="Event title" style={{ width: "100%", marginBottom: 10 }} />
            <input type="date" value={newEvent.date} onChange={e => setNewEvent(p => ({ ...p, date: e.target.value, endDate: p.endDate && p.endDate < e.target.value ? e.target.value : p.endDate }))} style={{ ...selStyle, width: "100%", marginBottom: 10 }} />
            <label style={{ display: "flex", alignItems: "center", gap: 7, marginBottom: newEvent.endDate ? 8 : 10, fontSize: 12.5, color: T.textMuted, cursor: "pointer" }}>
              <input type="checkbox" checked={!!newEvent.endDate} onChange={e => setNewEvent(p => ({ ...p, endDate: e.target.checked ? p.date : "" }))} />
              Multi-day event (e.g. a vacation)
            </label>
            {!!newEvent.endDate && (
              <input type="date" value={newEvent.endDate} min={newEvent.date} onChange={e => setNewEvent(p => ({ ...p, endDate: e.target.value }))} style={{ ...selStyle, width: "100%", marginBottom: 10 }} title="Last day of the event" />
            )}
            <select value={newEvent.type} onChange={e => setNewEvent(p => ({ ...p, type: e.target.value }))} style={{ ...selStyle, width: "100%", marginBottom: newEvent.type === "other" ? 8 : 10 }}>
              {["test", "quiz", "exam", "final", "assignment", "homework", "project", "presentation", "essay/paper", "lab", "study session", "interview", "appointment", "meeting", "practice", "game/match", "rehearsal", "trip", "vacation", "sick day", "holiday", "birthday", "deadline", "out", "other"].map(t => <option key={t}>{t}</option>)}
            </select>
            {newEvent.type === "other" && (
              <Input T={T} autoFocus value={newEvent.customType} onChange={e => setNewEvent(p => ({ ...p, customType: e.target.value }))} placeholder="What kind of event is it?" style={{ width: "100%", marginBottom: 10 }} />
            )}
            <textarea value={newEvent.description} onChange={e => setNewEvent(p => ({ ...p, description: e.target.value }))} placeholder="Description — details for the Tutor to use (chapters, topics, format, anything worth knowing)" rows={3}
              style={{ width: "100%", padding: "9px 12px", borderRadius: 9, border: `1px solid ${T.border}`, background: T.inputBg, color: T.inputColor, fontSize: 13, resize: "none", marginBottom: 12, fontFamily: "inherit" }} />
            <div style={{ display: "flex", gap: 8, marginBottom: 16 }}>
              {["#60a5fa", "#4ade80", "#f97316", "#c084fc", "#fb7185", "#ef4444"].map(c => (
                <button key={c} onClick={() => setNewEvent(p => ({ ...p, color: c }))} style={{ width: 28, height: 28, borderRadius: "50%", background: c, border: newEvent.color === c ? "3px solid #1e293b" : "none", cursor: "pointer" }} />
              ))}
            </div>
            <div style={{ display: "flex", gap: 10 }}>
              <Btn col={col} variant="ghost" onClick={() => { setShowAdd(false); setNewEvent(blankEvent); }} style={{ flex: 1 }}>Cancel</Btn>
              <Btn col={col} onClick={saveEvent} style={{ flex: 1 }}>{newEvent.id ? "Save" : "Add"}</Btn>
            </div>
          </div>
        </div>
      )}

      {/* Styled like a Notion day page: a quiet header (no boxy title bar), events as plain
          rows separated by hairlines rather than colored card blocks, a small dot for color
          instead of a thick border, and a understated "+ New event" row instead of a button —
          reads like a simple document, not a stack of widgets. */}
      {dayView && (() => {
        const dayEvents = eventsMap[dayView] || [];
        const holiday = holidayMap[dayView];
        const d = new Date(dayView + "T00:00:00");
        const weekday = d.toLocaleDateString("default", { weekday: "long" });
        const monthDay = d.toLocaleDateString("default", { month: "long", day: "numeric", year: "numeric" });
        return (
          <div onClick={() => setDayView(null)} style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.5)", zIndex: 300, display: "flex", alignItems: "center", justifyContent: "center", padding: 20 }}>
            <div onClick={e => e.stopPropagation()} style={{ background: isDark ? (minimal ? "#232323" : "#1c2433") : T.surface, borderRadius: 12, maxWidth: 480, width: "100%", maxHeight: "82vh", overflowY: "auto", border: `1px solid ${T.border}`, boxShadow: "var(--sh-lg)" }}>
              <div style={{ padding: "28px 32px 16px" }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: 4 }}>
                  <div style={{ fontSize: 12, fontWeight: 600, color: T.textMuted, textTransform: "uppercase", letterSpacing: "0.05em" }}>{weekday}</div>
                  <button onClick={() => setDayView(null)} style={{ background: "none", border: "none", cursor: "pointer", fontSize: 18, color: T.textMuted, lineHeight: 1, padding: 2, marginTop: -4 }}>×</button>
                </div>
                <div style={{ fontWeight: 800, fontSize: 26, color: T.text, letterSpacing: "-0.01em" }}>{monthDay}</div>
                {holiday && <div style={{ marginTop: 8, display: "inline-block", fontSize: 11, fontWeight: 600, color: col.primary, background: isDark ? col.primary + "1a" : col.light, borderRadius: 20, padding: "3px 10px" }}>{holiday}</div>}
              </div>

              <div style={{ borderTop: `1px solid ${T.border}`, padding: "4px 32px" }}>
                {dayEvents.length > 0 ? (
                  dayEvents.map(e => (
                    <div key={e.id} className="lift" style={{ padding: "14px 0", borderBottom: `1px solid ${T.border}` }}>
                      <div style={{ display: "flex", alignItems: "flex-start", gap: 10 }}>
                        <span style={{ width: 8, height: 8, borderRadius: "50%", background: e.color, flexShrink: 0, marginTop: 6 }} />
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                            <div style={{ fontWeight: 600, fontSize: 14.5, color: T.text }}>{e.title}</div>
                            <div style={{ fontSize: 10.5, fontWeight: 600, color: T.textMuted, textTransform: "capitalize", background: T.surface2, borderRadius: 20, padding: "2px 8px" }}>{e.type}</div>
                          </div>
                          {e.endDate && <div style={{ fontSize: 11.5, color: T.textMuted, marginTop: 3 }}>{e.date} → {e.endDate}</div>}
                          {e.description && <div style={{ fontSize: 12.5, color: T.textMuted, marginTop: 5, lineHeight: 1.55 }}>{e.description}</div>}
                          <button onClick={() => generatePlan(e)} style={{ marginTop: 7, background: "none", border: "none", cursor: "pointer", color: col.primary, fontSize: 11.5, fontWeight: 700, padding: 0 }}>{e.plan ? "View study plan →" : "Generate a study plan →"}</button>
                        </div>
                        <div style={{ display: "flex", gap: 2, flexShrink: 0 }}>
                          <button onClick={() => { setDayView(null); startEditEvent(e); }} title="Edit" style={{ background: "none", border: "none", cursor: "pointer", color: T.textMuted, padding: 5, display: "flex", borderRadius: 6 }}>
                            <svg width="13" height="13" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M9.5 2.5l2 2-6.5 6.5H3v-2z" /></svg>
                          </button>
                          <button onClick={() => setTestEvents(prev => prev.filter(x => x.id !== e.id))} title="Delete" style={{ background: "none", border: "none", cursor: "pointer", color: T.textMuted, padding: 5, display: "flex", borderRadius: 6 }}>
                            <svg width="13" height="13" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"><path d="M3 3l8 8M11 3l-8 8" /></svg>
                          </button>
                        </div>
                      </div>
                    </div>
                  ))
                ) : (
                  <div style={{ padding: "18px 0", fontSize: 13, color: T.textMuted }}>Nothing on the calendar for this day yet.</div>
                )}

                <button onClick={() => { setDayView(null); startAddEvent(dayView); }} style={{ width: "100%", display: "flex", alignItems: "center", gap: 8, padding: "14px 0 20px", background: "none", border: "none", cursor: "pointer", color: T.textMuted, fontSize: 13.5, fontWeight: 500, textAlign: "left" }}>
                  <span style={{ fontSize: 15, lineHeight: 1 }}>+</span> New event
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {selectedEvent && (
        <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.6)", zIndex: 300, display: "flex", alignItems: "center", justifyContent: "center", padding: 20 }}>
          <div style={{ background: isDark ? (minimal ? "#232323" : "#1c2433") : T.surface, borderRadius: 16, padding: 24, maxWidth: 500, width: "100%", maxHeight: "80vh", overflowY: "auto", border: `1px solid ${T.border}` }}>
            <div style={{ fontWeight: 700, fontSize: 15, marginBottom: 12, color: T.text }}>Study Plan: {selectedEvent.title}</div>
            {!plan && !loadingPlan ? (
              <>
                <div style={{ fontSize: 12, color: T.textMuted, marginBottom: 12 }}>How much time do you actually have? The plan gets paced to that instead of assuming you have all day.</div>
                <Input T={T} value={planTime.amount} onChange={e => setPlanTime(p => ({ ...p, amount: e.target.value }))} placeholder="How much time do you have? (e.g. 2 hours a day) — required" style={{ width: "100%", marginBottom: 10 }} />
                <Input T={T} value={planTime.when} onChange={e => setPlanTime(p => ({ ...p, when: e.target.value }))} placeholder="What time works best? (e.g. evenings after 6) — optional" style={{ width: "100%", marginBottom: 16 }} />
                <div style={{ display: "flex", gap: 10 }}>
                  <Btn col={col} variant="ghost" onClick={() => setSelectedEvent(null)} style={{ flex: 1 }}>Cancel</Btn>
                  <Btn col={col} onClick={runPlan} style={{ flex: 2, opacity: planTime.amount.trim() ? 1 : 0.6 }} disabled={!planTime.amount.trim()}>Generate plan</Btn>
                </div>
              </>
            ) : (
              <>
                {loadingPlan
                  ? <div style={{ textAlign: "center", padding: 32, color: T.textMuted }}>Generating your plan<Dots /></div>
                  : <div style={{ whiteSpace: "pre-wrap", fontSize: 13, lineHeight: 1.7, color: T.text, background: T.surface2, borderRadius: 10, padding: 16 }}>{plan}</div>
                }
                {!loadingPlan && selectedEvent.plan === plan && (
                  <div style={{ fontSize: 11, color: T.textMuted, marginTop: 8 }}>✓ Saved to this event</div>
                )}
                {!loadingPlan && (
                  <div style={{ display: "flex", gap: 10, marginTop: 12 }}>
                    <Btn col={col} variant="secondary" onClick={() => { setSelectedEvent(null); setPlan(""); }} style={{ flex: 1 }}>Got it</Btn>
                    <Btn col={col} onClick={savePlan} style={{ flex: 1 }} disabled={selectedEvent.plan === plan}>Save</Btn>
                  </div>
                )}
                {!loadingPlan && (
                  <button onClick={() => setPlan("")} style={{ display: "block", margin: "10px auto 0", background: "none", border: "none", cursor: "pointer", color: col.primary, fontSize: 12, fontWeight: 600 }}>Make a new plan instead</button>
                )}
              </>
            )}
          </div>
        </div>
      )}

      {/* Insert File — a tiny iOS-style action sheet: a grouped card of the three choices,
          then a separate "Cancel" button below it with a gap, anchored to the bottom of the
          screen the way a real action sheet is rather than centered like the app's other modals. */}
      {showInsertMenu && (
        <div onClick={() => setShowInsertMenu(false)} style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.4)", zIndex: 320, display: "flex", alignItems: "flex-end", justifyContent: "center", padding: 16 }}>
          <div onClick={e => e.stopPropagation()} style={{ width: "100%", maxWidth: 340, display: "flex", flexDirection: "column", gap: 8, marginBottom: 8 }}>
            <div style={{ background: isDark ? "#232b3a" : "#fff", borderRadius: 14, overflow: "hidden", boxShadow: "var(--sh-lg)" }}>
              <button onClick={() => { setShowInsertMenu(false); canUseNativeCamera ? cameraInputRef.current?.click() : setShowCamera(true); }} style={{ display: "block", width: "100%", padding: "16px 18px", background: "none", border: "none", cursor: "pointer", fontSize: 16, fontWeight: 500, color: col.primary, textAlign: "center" }}>Take a Picture</button>
              <div style={{ height: 1, background: T.border }} />
              {/* ONE button doing both: tap picks files, press-and-hold (or right-click) picks
                  a whole folder instead — see useFileOrFolderPress. */}
              <button
                {...fileOrFolderPress}
                title="Tap to insert a file — press and hold (or right-click) to insert a whole folder"
                style={{ display: "block", width: "100%", padding: "16px 18px", background: "none", border: "none", cursor: "pointer", fontSize: 16, fontWeight: 500, color: col.primary, textAlign: "center" }}
              >Insert a File</button>
              <div style={{ height: 1, background: T.border }} />
              <button onClick={() => { setShowInsertMenu(false); photoInputRef.current?.click(); }} style={{ display: "block", width: "100%", padding: "16px 18px", background: "none", border: "none", cursor: "pointer", fontSize: 16, fontWeight: 500, color: col.primary, textAlign: "center" }}>Photo Library</button>
            </div>
            <button onClick={() => setShowInsertMenu(false)} style={{ background: isDark ? "#232b3a" : "#fff", borderRadius: 14, border: "none", cursor: "pointer", padding: "16px 18px", fontSize: 16, fontWeight: 700, color: col.primary, boxShadow: "var(--sh-lg)" }}>Cancel</button>
          </div>
        </div>
      )}
      <input ref={fileInputRef} type="file" multiple accept="image/*,.pdf,.doc,.docx,.ppt,.pptx,.txt,.md,.csv,.tsv,.xls,.xlsx" style={{ display: "none" }} onChange={e => { importEventsFromFiles(e.target.files); e.target.value = ""; }} />
      {/* Lets the native picker select a whole folder at once instead of every file inside it
          one by one — webkitdirectory/directory cover Chrome/Safari/Edge and Firefox respectively. */}
      <input ref={folderInputRef} type="file" webkitdirectory="" directory="" mozdirectory="" multiple style={{ display: "none" }} onChange={e => { importEventsFromFiles(e.target.files); e.target.value = ""; }} />
      <input ref={photoInputRef} type="file" multiple accept="image/*" style={{ display: "none" }} onChange={e => { importEventsFromFiles(e.target.files); e.target.value = ""; }} />
      <input ref={cameraInputRef} type="file" accept="image/*" capture="environment" style={{ display: "none" }} onChange={e => { const f = e.target.files[0]; e.target.value = ""; if (f) importEventsFromFile(f); }} />
      <CameraCapture open={showCamera} col={col} isDark={isDark} T={T} onClose={() => setShowCamera(false)} onCapture={(file) => { setShowCamera(false); importEventsFromFile(file); }} />
    </div>
  );
}

// ============================================================
// AI TUTOR PAGE
// ============================================================
// Convert plain-text / LaTeX math into real Unicode symbols (√, ², ×, π, ≤ …).
const SUP_MAP = { "0": "⁰", "1": "¹", "2": "²", "3": "³", "4": "⁴", "5": "⁵", "6": "⁶", "7": "⁷", "8": "⁸", "9": "⁹", "+": "⁺", "-": "⁻", "=": "⁼", "(": "⁽", ")": "⁾", "n": "ⁿ", "i": "ⁱ", "a": "ᵃ", "b": "ᵇ", "c": "ᶜ", "x": "ˣ", "y": "ʸ", ".": "·" };
const toSup = (str) => String(str).split("").map(ch => SUP_MAP[ch] ?? ch).join("");
function mathify(input) {
  if (!input) return input;
  let s = String(input);
  const wrap = (a, b) => {
    const w = (x) => (/^[\w.]+$/.test(x.trim()) ? x.trim() : "(" + x.trim() + ")");
    return w(a) + "/" + w(b);
  };
  // fractions: \frac{a}{b}, frac{a}{b}, frac(a,b)
  s = s.replace(/\\?frac\s*\{([^{}]*)\}\s*\{([^{}]*)\}/g, (m, a, b) => wrap(a, b));
  s = s.replace(/\\?frac\s*\(([^()]*)\)\s*\(([^()]*)\)/g, (m, a, b) => wrap(a, b));
  s = s.replace(/\\?frac\s*\(([^(),]*),\s*([^()]*)\)/g, (m, a, b) => wrap(a, b));
  // square roots
  s = s.replace(/\\?sqrt\s*\{([^{}]*)\}/g, "√($1)");
  s = s.replace(/\\?sqrt\s*\(([^()]*)\)/g, "√($1)");
  s = s.replace(/\\?sqrt\s+([A-Za-z0-9.]+)/g, "√$1");
  // exponents
  s = s.replace(/\^\{([^{}]*)\}/g, (m, g) => toSup(g));
  s = s.replace(/\^\(([^()]*)\)/g, (m, g) => toSup("(" + g + ")"));
  s = s.replace(/\^(-?\d+)/g, (m, g) => toSup(g));
  s = s.replace(/\^([A-Za-z0-9])/g, (m, g) => toSup(g));
  // greek + named constants (whole word only)
  const greek = { pi: "π", theta: "θ", alpha: "α", beta: "β", gamma: "γ", delta: "δ", Delta: "Δ", lambda: "λ", mu: "μ", sigma: "σ", Sigma: "Σ", omega: "ω", Omega: "Ω", phi: "φ", rho: "ρ", tau: "τ" };
  s = s.replace(/\\?\b(pi|theta|alpha|beta|gamma|delta|Delta|lambda|mu|sigma|Sigma|omega|Omega|phi|rho|tau)\b/g, (m, g) => greek[g] || m);
  // operators & relations
  s = s.replace(/\\times/g, " × ").replace(/(\w|\))\s*\*\s*(?=\w|\()/g, "$1 × ");
  s = s.replace(/\\cdot/g, " · ").replace(/\\div/g, " ÷ ");
  s = s.replace(/\\(?:le|leq)\b/g, " ≤ ").replace(/\\(?:ge|geq)\b/g, " ≥ ").replace(/\\neq\b/g, " ≠ ");
  s = s.replace(/<=/g, "≤").replace(/>=/g, "≥").replace(/!=/g, "≠");
  s = s.replace(/\+\/-|\+-/g, "±").replace(/\\pm\b/g, "±");
  s = s.replace(/\\(?:infty|infinity)\b|\binfinity\b/g, "∞");
  s = s.replace(/->/g, "→").replace(/=>/g, "⇒").replace(/\\degree(?:s)?\b|\bdegrees\b/g, "°");
  // common vulgar fractions
  // Vulgar fractions (no lookbehind — Safari < 16.4 compatible)
  const FRAC = { "1/2": "½", "1/3": "⅓", "2/3": "⅔", "1/4": "¼", "3/4": "¾" };
  s = s.replace(/(^|[^\d.])([13]\/[234]|2\/3)(?![\d.])/g, (m, pre, f) => pre + (FRAC[f] || f));
  return s;
}

// A real stacked fraction — numerator over a rule over the denominator — used when the
// LaTeX toggle is on. Inline so it flows mid-sentence; sized/centered to sit on the text baseline.
function Frac({ num, den }) {
  return (
    <span style={{ display: "inline-flex", flexDirection: "column", alignItems: "center", verticalAlign: "middle", textAlign: "center", margin: "0 0.18em", fontSize: "0.92em" }}>
      <span style={{ padding: "0 0.35em", lineHeight: 1.08 }}>{num}</span>
      <span style={{ padding: "0.04em 0.35em 0", lineHeight: 1.08, borderTop: "0.07em solid currentColor", width: "100%" }}>{den}</span>
    </span>
  );
}
// Split a string into Unicode-mathified text plus real stacked <Frac> nodes, for
// \frac{a}{b} / frac{a}{b} / \frac(a)(b) / frac(a,b). The numerator and denominator are
// themselves mathify'd (exponents, roots, greek); a nested fraction inside one of them
// falls back to inline a/b (rare in everyday math). Returns an array of nodes.
function mathNodesFrac(input, keyBase = "mf") {
  const s = String(input ?? "");
  const re = /\\?frac\s*\{([^{}]*)\}\s*\{([^{}]*)\}|\\?frac\s*\(([^()]*)\)\s*\(([^()]*)\)|\\?frac\s*\(([^(),]*),\s*([^()]*)\)/g;
  const out = [];
  let last = 0, m, k = 0;
  while ((m = re.exec(s)) !== null) {
    if (m.index > last) out.push(mathify(s.slice(last, m.index)));
    const a = m[1] ?? m[3] ?? m[5] ?? "";
    const b = m[2] ?? m[4] ?? m[6] ?? "";
    out.push(<Frac key={`${keyBase}-${k}`} num={mathify(a)} den={mathify(b)} />);
    last = re.lastIndex; k++;
  }
  if (last < s.length) out.push(mathify(s.slice(last)));
  return out;
}
// Real math typesetting for anything wrapped in $...$/$$...$$ (or the equivalent \(...\)/
// \[...\]) — proper stacked fractions, radicals with a vinculum over the right span, raised
// exponents/subscripts, sums, integrals, matrices, all of it — instead of the plain-Unicode
// approximations mathify() has to fall back to. Renders once per unique source and caches the
// result, since the same expression (a repeated formula, a re-rendered chat history) is common.
const katexHtmlCache = new Map();
function katexHtml(src, displayMode) {
  const key = (displayMode ? "d:" : "i:") + src;
  if (katexHtmlCache.has(key)) return katexHtmlCache.get(key);
  let safe = null;
  try {
    // strict:"ignore" — a student's or the AI's LaTeX is often not textbook-perfect (a stray
    // unit, an unescaped %); don't refuse to render over that. throwOnError:false makes KaTeX
    // render genuinely broken input as inline error text instead of throwing.
    const html = katex.renderToString(src, { throwOnError: false, displayMode, strict: "ignore", output: "html" });
    safe = DOMPurify.sanitize(html, { USE_PROFILES: { html: true } });
  } catch { safe = null; }
  if (katexHtmlCache.size > 500) katexHtmlCache.clear(); // formulas are short; this is plenty of headroom before it's worth bounding harder
  katexHtmlCache.set(key, safe);
  return safe;
}
function Katex({ src, display }) {
  const html = useMemo(() => katexHtml(src, !!display), [src, display]);
  if (!html) return <>{src}</>; // couldn't render at all — show the raw source rather than nothing
  return display
    ? <div style={{ margin: "6px 0", overflowX: "auto" }} dangerouslySetInnerHTML={{ __html: html }} />
    : <span dangerouslySetInnerHTML={{ __html: html }} />;
}
// Finds $$...$$ / \[...\] (display) and $...$ / \(...\) (inline) math spans in a string.
// `onMath(src, display, key)` builds the rendered node for each; `onText(str, key)` handles
// everything in between (still run through mathNodesFrac, so a bare \frac{}{} typed before this
// existed — no $ signs — still upgrades instead of only working with the new delimiters).
function scanMath(s, onMath, onText, keyBase) {
  const out = [];
  const re = /\$\$([^$]+?)\$\$|\\\[([\s\S]+?)\\\]|\$([^$\n]+?)\$|\\\(([\s\S]+?)\\\)/g;
  let last = 0, m, k = 0;
  while ((m = re.exec(s)) !== null) {
    if (m.index > last) out.push(...onText(s.slice(last, m.index), `${keyBase}-t${k}`));
    const display = m[1] !== undefined || m[2] !== undefined;
    out.push(onMath((m[1] ?? m[2] ?? m[3] ?? m[4]).trim(), display, `${keyBase}-m${k}`));
    last = re.lastIndex; k++;
  }
  if (last < s.length) out.push(...onText(s.slice(last), `${keyBase}-t${k}`));
  return out;
}
// Same delimiters, but for when the LaTeX toggle is off — extracts the bare source (dropping
// the $ / \( \) wrappers) so it still reads as plain math text via mathify, instead of leaving
// literal dollar signs and backslashes visible.
function stripMathDelims(s) {
  return s.replace(/\$\$([^$]+?)\$\$|\\\[([\s\S]+?)\\\]|\$([^$\n]+?)\$|\\\(([\s\S]+?)\\\)/g, (mm, a, b, c, d) => a ?? b ?? c ?? d);
}
// Renders one text fragment's math. LaTeX toggle OFF → the original Unicode-only behavior
// (fractions collapse to a/b, $ delimiters stripped). ON → anything in $...$/$$...$$ (or
// \(...\)/\[...\]) is real typeset math; bare \frac{}{} outside any delimiter still upgrades to
// a stacked fraction the same way it always has. Reads the toggle from context so callers don't
// thread a prop.
function MathText({ children }) {
  const latex = useContext(LatexModeContext);
  const s = String(children ?? "");
  if (!latex) return <>{mathify(stripMathDelims(s))}</>;
  if (!/\$|\\\(|\\\[/.test(s)) return <>{/frac/i.test(s) ? mathNodesFrac(s) : mathify(s)}</>;
  return <>{scanMath(s,
    (src, display, key) => <Katex key={key} src={src} display={display} />,
    (text, key) => mathNodesFrac(text, key),
    "mx"
  )}</>;
}

// Strip markdown bold/asterisks and any LaTeX delimiters; normalize bullets; render real math
// symbols. Also a backstop for two prompt rules the model can still slip on: dropping any
// generic "Hey there!" opener, and stripping emoji — the app uses real icons, not emoji.
function cleanTutor(t) {
  return mathify(stripMathDelims((t || "")
    .replace(/\*\*/g, "")
    .replace(/__/g, "")
    .replace(/`{1,3}/g, "")
    .replace(/^\s*[-*]\s+/gm, "• ")
    .replace(/^\s*(hey|hi|hello|hiya)\b(\s+there)?\s*[!.,]?\s*\n*/i, "")
    .replace(/\p{Extended_Pictographic}|\p{Regional_Indicator}/gu, "")
    .replace(/[‍️⃣]/g, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/[ \t]+([.,!?;:])/g, "$1")
    .trim()));
}
// Like cleanTutor, but KEEPS inline emphasis markers (**bold**, *italic*, `code`) so the tutor
// renderer can turn them into real styled text. Deliberately does NOT run mathify here — that
// happens per text-segment in renderInlineMd, so a stray "*" meant as emphasis is never mistaken
// for a multiplication sign. Also deliberately does NOT strip $ / \( \) \[ \] — those are real
// math delimiters now, and MathText downstream needs to see them intact.
function cleanTutorRich(t) {
  return (t || "")
    .replace(/^\s*[-*]\s+/gm, "• ")
    .replace(/^\s*(hey|hi|hello|hiya)\b(\s+there)?\s*[!.,]?\s*\n*/i, "")
    .replace(/\p{Extended_Pictographic}|\p{Regional_Indicator}/gu, "")
    .replace(/[‍️⃣]/g, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/[ \t]+([.,!?;:])/g, "$1")
    .trim();
}

// Turn one line's inline markdown (**bold**, *italic*, `code`) into React nodes, running mathify
// on the plain-text pieces (and inside emphasis) so math symbols still render. Bold is tried
// before italic so "**x**" doesn't get eaten as italic first.
function renderInlineMd(text, keyBase) {
  const out = [];
  // Italic requires the text to start and end with a non-space char, so a stray multiplication
  // "*" (e.g. "2 * 3" or "2*3") never opens an italic run that swallows the rest of the line.
  const re = /\*\*([^*]+?)\*\*|`([^`]+?)`|\*([^*\s](?:[^*\n]*?[^*\s])?)\*/g;
  let last = 0, m, k = 0;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) out.push(<MathText key={`${keyBase}-p${k}`}>{text.slice(last, m.index)}</MathText>);
    if (m[1] !== undefined) out.push(<strong key={`${keyBase}-${k}`}><MathText>{m[1]}</MathText></strong>);
    else if (m[2] !== undefined) out.push(<code key={`${keyBase}-${k}`} style={{ fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", fontSize: "0.9em", background: "rgba(127,127,127,0.15)", padding: "1px 5px", borderRadius: 5 }}>{m[2]}</code>);
    else if (m[3] !== undefined) out.push(<em key={`${keyBase}-${k}`}><MathText>{m[3]}</MathText></em>);
    last = m.index + m[0].length;
    k++;
  }
  if (last < text.length) out.push(<MathText key={`${keyBase}-p${k}`}>{text.slice(last)}</MathText>);
  return out;
}

// Is this line a header like "Step 4", "Step 4:", a markdown heading, or a short ALL-CAPS title?
function isHeaderLine(line) {
  const t = line.trim();
  if (!t) return false;
  if (/^#{1,6}\s+/.test(t)) return true;
  if (/^(step|part|phase|problem|example|solution)\s*\d*\s*[:.)]?\s*$/i.test(t)) return true;
  if (/^(step|part|phase)\s*\d+\s*[:.)]/i.test(t)) return true;
  if (t.length <= 40 && /[A-Z]/.test(t) && t === t.toUpperCase() && /^[A-Z0-9 ,'"\-:()]+$/.test(t)) return true;
  return false;
}
// A GitHub-style markdown table the tutor emitted (| a | b | \n |---|---| \n | 1 | 2 |),
// rendered as a real scrollable table. Cells run through renderInlineMd so **bold**/`code`/math
// inside a cell still formats. Theme colors come in via props so it matches light/dark.
function TutorTable({ header, rows, color, headerColor }) {
  return (
    <div style={{ overflowX: "auto", margin: "10px 0" }}>
      <table style={{ borderCollapse: "collapse", width: "100%", fontSize: 14.5 }}>
        <thead>
          <tr>
            {header.map((h, j) => (
              <th key={j} style={{ textAlign: "left", padding: "7px 11px", borderBottom: `2px solid ${headerColor}`, color: headerColor, fontWeight: 800, whiteSpace: "nowrap" }}>{renderInlineMd(h, `th${j}`)}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, ri) => (
            <tr key={ri}>
              {header.map((_, ci) => (
                <td key={ci} style={{ padding: "6px 11px", borderBottom: "1px solid rgba(127,127,127,0.22)", color, verticalAlign: "top" }}>{renderInlineMd(r[ci] || "", `td${ri}-${ci}`)}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// A markdown table is a row of |cells|, then a |---|---| separator, then more |cell| rows.
const isTableRow = (l) => /^\s*\|.*\|\s*$/.test(l);
const isTableSeparator = (l) => l.includes("-") && /^\s*\|?[\s:|-]+\|?\s*$/.test(l);
const splitTableCells = (l) => l.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());

function TutorText({ text, color, headerColor }) {
  const lines = cleanTutorRich(text).split("\n");
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const raw = lines[i];
    // Table block: a header row immediately followed by a separator row.
    if (isTableRow(raw) && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const header = splitTableCells(raw);
      i += 2;
      const rows = [];
      while (i < lines.length && isTableRow(lines[i])) { rows.push(splitTableCells(lines[i])); i++; }
      out.push(<TutorTable key={`tbl${i}`} header={header} rows={rows} color={color} headerColor={headerColor} />);
      continue;
    }
    if (raw.trim() === "") { out.push(<div key={i} style={{ height: 12 }} />); i++; continue; }
    if (isHeaderLine(raw)) {
      const clean = raw.replace(/^#{1,6}\s+/, "").replace(/\*\*|`/g, "").trim();
      out.push(<div key={i} style={{ fontSize: 17, fontWeight: 800, color: headerColor, margin: "14px 0 6px", lineHeight: 1.3 }}><MathText>{clean}</MathText></div>);
      i++; continue;
    }
    // A little vertical breathing room between consecutive lines so a dense reply doesn't read
    // as one solid wall of text — paired with the roomier line-height below.
    out.push(<div key={i} style={{ fontSize: 16, lineHeight: 1.7, color, margin: "0 0 7px" }}>{renderInlineMd(raw, `t${i}`)}</div>);
    i++;
  }
  return <>{out}</>;
}

// The tutor diagram is raw model output injected as HTML below, so it's an untrusted string:
// a crafted prompt (e.g. text pasted from a PDF) can steer the model into emitting an <svg> with
// a <script>, an on*= handler, or a <foreignObject> that runs JS in the viewer's session. Run it
// through DOMPurify's SVG profile first so only inert drawing markup survives. Returns "" during
// SSR (no DOM) — the diagram is a post-interaction render, so this only matters for safety.
function sanitizeSvg(svg) {
  if (typeof window === "undefined") return "";
  return DOMPurify.sanitize(svg, { USE_PROFILES: { svg: true, svgFilters: true } });
}

// A tutor-built interactive (a clickable diagram, a drag-and-drop exercise, a mini simulation)
// is a full, untrusted HTML document with its own <script> — running that directly in the page
// would mean arbitrary AI-written JS executing with access to this app's own DOM, cookies, and
// session. An iframe with sandbox="allow-scripts" (deliberately WITHOUT allow-same-origin) gives
// it a genuinely isolated, opaque origin instead: its script can run and respond to clicks, but
// it cannot read this page's DOM, storage, or cookies, and cannot navigate the top window. That
// isolation is what makes it safe to let the model write real JS here at all.
function InteractiveWidget({ html }) {
  const [height, setHeight] = useState(420);
  const frameId = useMemo(() => "fm-interactive-" + Math.random().toString(36).slice(2), []);

  useEffect(() => {
    const onMessage = (e) => {
      if (e.data && e.data.__fminusInteractive === frameId && typeof e.data.height === "number") {
        setHeight(Math.min(Math.max(Math.ceil(e.data.height), 160), 900));
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [frameId]);

  // Appended rather than trusted from the model — reports real content height so the widget
  // isn't stuck at a guessed fixed size. postMessage works fine across the sandbox boundary;
  // it's explicitly exempted from sandboxing since it's the intended communication channel.
  const srcDoc = `${html}\n<script>(function(){function report(){try{parent.postMessage({__fminusInteractive:${JSON.stringify(frameId)},height:document.documentElement.scrollHeight},"*");}catch(err){}}window.addEventListener("load",report);try{new ResizeObserver(report).observe(document.documentElement);}catch(err){}setTimeout(report,300);setTimeout(report,1200);})();</script>`;

  return (
    <div style={{ margin: "8px 0", border: "1px solid rgba(127,127,127,0.25)", borderRadius: 12, overflow: "hidden", background: "#fff" }}>
      <iframe
        srcDoc={srcDoc}
        sandbox="allow-scripts"
        title="Interactive"
        style={{ width: "100%", height, border: "none", display: "block", transition: "height 0.15s ease" }}
      />
    </div>
  );
}

// Render an AI message: normal text, but if it contains an <svg> diagram, render that inline.
function renderAiMessage(text, T, col) {
  const str = String(text || "");
  const start = str.indexOf("<svg");
  if (start === -1) return <TutorText text={str} color={T.text} headerColor={col.primary} />;
  const end = str.indexOf("</svg>");
  const svg = sanitizeSvg(end !== -1 ? str.slice(start, end + 6) : str.slice(start));
  const before = str.slice(0, start).trim();
  const after = end !== -1 ? str.slice(end + 6).trim() : "";
  return (
    <>
      {before && <TutorText text={before} color={T.text} headerColor={col.primary} />}
      {svg && <div style={{ margin: "8px 0", padding: 10, background: "#fff", border: `1px solid ${T.border}`, borderRadius: 12, overflowX: "auto", textAlign: "center" }} dangerouslySetInnerHTML={{ __html: svg }} />}
      {after && <TutorText text={after} color={T.text} headerColor={col.primary} />}
    </>
  );
}

// Deterministic fallback for "go to my sets" style requests. The AI is also asked to emit a
// <navigate> tag for these, but gemini-3.5-flash-lite (chosen for tutor-chat speed) doesn't
// reliably comply with a bespoke tag instruction buried in a big system prompt — a tab flip
// is simple enough to detect for certain without needing the model's judgment at all.
const NAV_KEYWORDS = [
  ["library", ["my sets", "flashcards", "library", "sets"]],
  ["bin", ["resource bin", "bin", "files"]],
  ["calendar", ["calendar", "schedule"]],
  ["explore", ["explore", "premade sets", "premade"]],
  ["notes", ["notes"]],
  ["progress", ["progress", "stats", "analytics"]],
  ["badges", ["badges", "achievements"]],
  ["settings", ["settings"]],
  ["home", ["home"]],
];
function detectNavigateIntent(text) {
  const t = String(text || "").toLowerCase();
  if (!/\b(go(?:\s+back)?\s+to|take me to|show me|open|switch to|navigate to|pull up|flip to)\b/.test(t)) return null;
  for (const [page, keywords] of NAV_KEYWORDS) {
    if (keywords.some(k => new RegExp(`\\b${k.replace(/\s+/g, "\\s+")}\\b`).test(t))) return page;
  }
  return null;
}
// "Open the flashcards" should land IN a study session, not just on the Library list — this
// resolves both the mode (flashcards/test/match/learn) and which set, so the app can jump
// straight there instead of making the student click through one more time. When no set is
// named, defaults to the most recently created one rather than asking, per "make it autonomous."
const STUDY_ACTION_VERBS = /\b(open|start|do|play|begin|study|take|quiz me|test me|go(?:\s+back)?\s+to|take me to|show me|switch to|navigate to|pull up|flip to)\b/;
function detectStudyIntent(text, sets) {
  const t = String(text || "").toLowerCase();
  let mode = null;
  if (/\bflash\s*cards?\b/.test(t)) mode = "flashcards";
  else if (/\b(test|quiz)\b/.test(t)) mode = "test";
  else if (/\bmatch(?:ing)?\b/.test(t)) mode = "match";
  else if (/\blearn(?:ing)?\s+mode\b/.test(t)) mode = "learn";
  if (!mode || !STUDY_ACTION_VERBS.test(t) || !sets || !sets.length) return null;
  // Match on individual significant words ("biology" in "quiz me on biology"), not the whole
  // title — requiring the full title as a substring missed almost every real phrasing.
  const hasWord = (haystack, phrase) => String(phrase || "").toLowerCase().split(/\W+/).filter(w => w.length > 3).some(w => new RegExp(`\\b${w}\\b`).test(haystack));
  const named = sets.find(s => hasWord(t, s.title)) || sets.find(s => hasWord(t, s.subject));
  const target = named || sets[sets.length - 1];
  return { setId: target.id, mode };
}

// A note only became editable in-place once it was explicitly opened via its own "Tutor" button
// (anote, below) — asking to edit a note just by naming it, without having opened it first, fell
// through to the model just describing a rewrite in chat instead of a real edit. Same "match on
// significant words, not the exact full title" approach as detectStudyIntent's set-matching
// above, gated on the same edit-intent verbs the system prompt already asks the model to react
// to, so this doesn't fire on an unrelated question that just happens to mention a note's name
// ("what does my Biology notes say about mitosis" shouldn't attach for editing).
const NOTE_EDIT_VERBS = /\b(edit|rewrite|reorganiz|revis|update|add (this|that|it|to)|highlight|bold|underline|shorten|expand|fix|change (the )?formatting)/;
function detectNoteEditTarget(text, notes) {
  if (!notes || !notes.length || !NOTE_EDIT_VERBS.test(String(text || "").toLowerCase())) return null;
  const t = String(text || "").toLowerCase();
  const hasWord = (haystack, phrase) => String(phrase || "").toLowerCase().split(/\W+/).filter(w => w.length > 3).some(w => new RegExp(`\\b${w}\\b`).test(haystack));
  const matches = notes.filter(n => hasWord(t, n.title));
  if (!matches.length) return null;
  // The longest matching title wins, so "Bio" doesn't beat "Biology Chapter 3" when both exist.
  return matches.reduce((a, b) => (b.title.length > a.title.length ? b : a));
}

// A fast/lite model asked to write back a JSON "count" field is unreliable at actually changing
// it — it tends to anchor on whatever number appeared in its own prompt's example, so "change my
// test to 15 questions" could come back with the tag still saying 10. When the student's raw
// message states a count in plain text ("15 questions", "just 5 questions"), that number always
// overrides whatever the model put in <make_test>'s JSON — same "deterministic read wins" pattern
// as detectNavigateIntent/detectStudyIntent above.
function detectQuestionCount(text) {
  const m = String(text || "").match(/\b(\d{1,2})\s*questions?\b/i);
  return m ? Math.max(1, Math.min(25, parseInt(m[1], 10))) : null;
}

// A fillable, printable worksheet the tutor built from the student's open note or attached
// document. The student can type answers inline, print a clean blank copy, or have the tutor
// grade what they wrote. `worksheet` = { title, source, questions: [{ q, answer, feedback, correct }] }.
function WorksheetModal({ worksheet, onAnswer, onGrade, onClose, grading, col, isDark, T }) {
  const latexMode = useContext(LatexModeContext);
  if (!worksheet) return null;
  const qs = worksheet.questions;
  const graded = qs.some(q => q.feedback != null);
  const score = graded ? qs.filter(q => q.correct).length : 0;
  const answeredCount = qs.filter(q => (q.answer || "").trim()).length;

  // Print a clean, blank copy in a new tab — numbered questions with ruled answer lines and a
  // name/date header, styled for paper (serif, black on white) rather than the app's theme.
  const printWorksheet = () => {
    const esc = (s) => String(s || "").replace(/[&<>]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
    const items = qs.map((q) => `<li><div class="q">${mathToHtml(q.q, latexMode)}</div><div class="ln"></div><div class="ln"></div><div class="ln"></div></li>`).join("");
    const html = `<!doctype html><html><head><meta charset="utf-8"><title>${esc(worksheet.title)}</title>
      <link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/katex@0.18.4/dist/katex.min.css">
      <style>
      *{box-sizing:border-box}body{font-family:Georgia,'Times New Roman',serif;color:#111;margin:48px;line-height:1.5}
      h1{font-size:22px;margin:0 0 6px}.meta{display:flex;justify-content:space-between;font-size:13px;color:#333;border-bottom:2px solid #111;padding-bottom:10px;margin-bottom:22px}
      ol{padding-left:24px}li{margin:0 0 22px}.q{font-weight:600;margin-bottom:10px}.ln{border-bottom:1px solid #999;height:26px}
      @media print{body{margin:24px}}</style></head><body>
      <h1>${esc(worksheet.title)}</h1>
      <div class="meta"><span>Name: __________________________</span><span>Date: ______________</span></div>
      <ol>${items}</ol></body></html>`;
    const w = window.open("", "_blank");
    if (!w) { alert("Please allow pop-ups to print the worksheet."); return; }
    w.document.write(html); w.document.close(); w.focus();
    setTimeout(() => { try { w.print(); } catch { /* user can print manually */ } }, 300);
  };

  return (
    <div onClick={onClose} style={{ position: "fixed", inset: 0, zIndex: 200, background: "rgba(0,0,0,0.5)", display: "flex", alignItems: "center", justifyContent: "center", padding: 16, animation: "backdropIn 0.15s ease both" }}>
      <div onClick={e => e.stopPropagation()} style={{ width: "100%", maxWidth: 680, maxHeight: "90vh", display: "flex", flexDirection: "column", background: isDark ? "#161d29" : "#ffffff", borderRadius: 16, border: `1px solid ${T.border}`, boxShadow: "var(--sh-lg)", overflow: "hidden", animation: "panelIn 0.18s ease both" }}>
        {/* Header */}
        <div style={{ padding: "16px 20px", borderBottom: `1px solid ${T.border}`, display: "flex", alignItems: "center", gap: 12, flexShrink: 0 }}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontWeight: 800, fontSize: 17, color: T.text, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{worksheet.title}</div>
            <div style={{ fontSize: 12, color: T.textMuted, marginTop: 2 }}>
              {qs.length} question{qs.length === 1 ? "" : "s"}
              {graded ? ` · scored ${score}/${qs.length}` : ` · ${answeredCount}/${qs.length} answered`}
            </div>
          </div>
          <button onClick={printWorksheet} title="Print a blank copy" style={{ display: "flex", alignItems: "center", gap: 6, padding: "7px 12px", borderRadius: 9, background: isDark ? col.primary + "22" : col.light, color: col.primary, border: "none", cursor: "pointer", fontSize: 12.5, fontWeight: 700, flexShrink: 0 }}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="6 9 6 2 18 2 18 9"/><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/><rect x="6" y="14" width="12" height="8"/></svg>
            Print
          </button>
          <button onClick={onClose} title="Close" style={{ width: 32, height: 32, borderRadius: 8, background: "none", border: `1px solid ${T.border}`, color: T.textMuted, cursor: "pointer", fontSize: 16, flexShrink: 0 }}>×</button>
        </div>

        {/* Questions */}
        <div style={{ padding: "16px 20px", overflowY: "auto", flex: 1 }}>
          {qs.map((q, i) => (
            <div key={i} style={{ marginBottom: 20 }}>
              <div style={{ fontSize: 14.5, fontWeight: 600, color: T.text, lineHeight: 1.5, marginBottom: 8 }}>
                <span style={{ color: col.primary, fontWeight: 800 }}>{i + 1}.</span> <MathText>{q.q}</MathText>
              </div>
              <textarea
                value={q.answer || ""}
                onChange={e => onAnswer(i, e.target.value)}
                placeholder="Type your answer…"
                rows={2}
                style={{ width: "100%", padding: "9px 11px", borderRadius: 9, border: `1px solid ${q.feedback != null ? (q.correct ? "#16a34a" : "#ef4444") : T.border}`, background: T.inputBg, color: T.inputColor, fontSize: 13.5, lineHeight: 1.5, resize: "vertical", boxSizing: "border-box", fontFamily: "inherit" }}
              />
              {q.feedback != null && (
                <div style={{ marginTop: 6, display: "flex", gap: 7, alignItems: "flex-start", fontSize: 12.5, lineHeight: 1.5, color: q.correct ? "#15803d" : "#b91c1c", background: (q.correct ? "#16a34a" : "#ef4444") + "14", borderRadius: 8, padding: "7px 10px" }}>
                  <span style={{ fontWeight: 800, flexShrink: 0 }}>{q.correct ? "✓" : "✗"}</span>
                  <span><MathText>{q.feedback}</MathText></span>
                </div>
              )}
            </div>
          ))}
        </div>

        {/* Footer */}
        <div style={{ padding: "14px 20px", borderTop: `1px solid ${T.border}`, display: "flex", alignItems: "center", gap: 12, flexShrink: 0 }}>
          <div style={{ fontSize: 12, color: T.textMuted, flex: 1 }}>
            {graded ? "Edit your answers and check again, or print a fresh copy." : "Answer what you can, then let the tutor check your work."}
          </div>
          <button onClick={onGrade} disabled={grading || !answeredCount} style={{ padding: "9px 18px", borderRadius: 10, background: grading || !answeredCount ? T.border : col.primary, color: "#fff", border: "none", cursor: grading || !answeredCount ? "default" : "pointer", fontSize: 13, fontWeight: 700, flexShrink: 0 }}>
            {grading ? <>Checking<Dots /></> : graded ? "Check again" : "Check my answers"}
          </button>
        </div>
      </div>
    </div>
  );
}

function TutorPage({ messages, setMessages, chats, activeChatId, onNewChat, onSwitchChat, onDeleteChat, onDeleteAllChats, onRenameChat, sets, setSets, folders, folderColors, onOpenFolder, onNavigate, onCreateEvent, onEditEvent, onDeleteEvent, onStartStudy, onUndo, onFlipCard, binFiles, testEvents, dismissedTestReminders, onDismissTestReminder, xp, level, streak, streakFreezes, earnedBadges, userName, initialPrompt, clearPrompt, notes, setNotes, attachedNoteId, clearAttachedNote, attachedFileId, clearAttachedFile, col, isDark, T, earnBadge, soundOn, addNotification, addXP, inPanel, currentContext, trackEvent, requestConfirm }) {
  const minimal = useContext(MinimalModeContext);
  const mobile = useContext(MobileModeContext);
  const [renamingChatId, setRenamingChatId] = useState(null);
  const [renameDraft, setRenameDraft] = useState("");
  const startRename = (c, currentTitle) => { setRenamingChatId(c.id); setRenameDraft(c.name || currentTitle); };
  const commitRename = (id) => { onRenameChat(id, renameDraft); setRenamingChatId(null); };
  // Chat list sidebar — persistent in the full page (like Claude's), a toggleable overlay
  // in the narrow quick-access panel where there isn't room for a permanent side-by-side column.
  const [chatSidebarOpen, setChatSidebarOpen] = useState(false);
  const [fileDragOver, setFileDragOver] = useState(false); // dragging a real OS file over the chat
  // The note the tutor is currently "looking at" (live — edits show up immediately)
  const anote = attachedNoteId ? (notes || []).find(n => n.id === attachedNoteId) : null;
  const announcedNote = useRef(null);
  useEffect(() => {
    if (anote && announcedNote.current !== anote.id) {
      announcedNote.current = anote.id;
      setMessages(prev => [...prev, { role: "ai", text: `I'm looking at your note "${anote.title}". Ask me to edit it, highlight or bold the key parts, tell you what's most important to study, make a printable worksheet from it, quiz you on it, or turn it into a diagram.` }]);
    }
  }, [attachedNoteId]);
  const [input, setInput] = useState("");
  // Dictation appends onto whatever was already typed — dictationBase snapshots that text the
  // moment listening starts, so live results (final + interim) always compose onto it correctly
  // rather than either overwriting it or double-appending on every partial result.
  const dictationBase = useRef("");
  const { listening: dictating, supported: dictationSupported, toggle: toggleDictation } = useDictation((finalText, interim) => {
    setInput((dictationBase.current + " " + finalText + interim).trim());
  }, (msg) => addNotification(msg));
  const startDictation = () => { dictationBase.current = input; toggleDictation(); earnBadge && earnBadge("b44"); };
  const [loading, setLoading] = useState(false);
  // ChatGPT-style: don't flash the thinking dots for fast replies — only show them
  // once a response has actually taken a beat (1s) to come back.
  const [showThinking, setShowThinking] = useState(false);
  useEffect(() => {
    if (!loading) { setShowThinking(false); return; }
    const t = setTimeout(() => setShowThinking(true), 1000);
    return () => clearTimeout(t);
  }, [loading]);
  const [streaming, setStreaming] = useState(false);
  // Rich (markdown/LaTeX) formatting now renders progressively as a reply streams in, instead
  // of only once at the very end — but re-parsing the WHOLE accumulated reply from scratch on
  // every ~20-40ms word tick (see revealReply) can't keep up on a phone for a long, list-heavy
  // reply. useDeferredValue keeps the raw text updating every tick (cheap) while letting React
  // itself decide how often it can actually afford to recompute the expensive parsed version,
  // backing off automatically on a slower device instead of a hand-picked interval.
  const lastMessage = messages[messages.length - 1];
  const deferredStreamText = useDeferredValue(lastMessage && lastMessage.streaming ? lastMessage.text : "");
  // Editing a past prompt (ChatGPT-style): which message index is being edited, and its
  // in-progress draft text. Saving truncates the conversation back to just before that
  // message and resends the edited text, so a stale exchange never lingers below it.
  const [editingIndex, setEditingIndex] = useState(null);
  const [editDraft, setEditDraft] = useState("");
  const [doc, setDoc] = useState(null); // { name, text, image, media, mediaType, mediaKind } attached document/screenshot/recording — `media`+mediaKind ("audio"|"video") for a lecture recording, `image` for a photo/screenshot
  // A tutor-generated worksheet the student is filling in / getting graded — see WorksheetModal.
  const [worksheet, setWorksheet] = useState(null);
  const [grading, setGrading] = useState(false);

  // The paperclip opens a small action sheet — Photos / Files / Take a Picture — same three
  // choices (and same bottom-sheet style) as the Calendar's "File" button, instead of going
  // straight to one plain file picker.
  const [showAttachMenu, setShowAttachMenu] = useState(false);
  const tutorPhotoInputRef = useRef(null);
  const tutorDocInputRef = useRef(null);
  const cameraInputRef = useRef(null);
  const canUseNativeCamera = useCanUseNativeCamera();
  const [showCamera, setShowCamera] = useState(false);

  // A one-time heads-up instead of the AI re-nagging about the same upcoming test on every
  // reply: shown once per test until thumbs-upped, then it's gone for good (dismissedTestReminders).
  const soonestTest = testEvents
    .filter(e => !dismissedTestReminders.includes(e.id))
    .map(e => ({ ...e, daysAway: Math.ceil((new Date(e.date) - new Date()) / 86400000) }))
    .filter(e => e.daysAway >= 0 && e.daysAway <= 7)
    .sort((a, b) => a.daysAway - b.daysAway)[0];
  const [quizzing, setQuizzing] = useState(false);
  const bottomRef = useRef();
  // Input box grows with what you type (like ChatGPT's) instead of scrolling internally,
  // up to a max height — past that it scrolls, same as a normal textarea would.
  const inputRef = useRef(null);
  const INPUT_MIN_H = 52, INPUT_MAX_H = 220;
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = Math.min(INPUT_MAX_H, Math.max(INPUT_MIN_H, el.scrollHeight)) + "px";
    // Only becomes scrollable once real content actually exceeds the max height —
    // otherwise a box that's merely full (not overflowing) can show a hairline scrollbar.
    el.style.overflowY = el.scrollHeight > INPUT_MAX_H ? "auto" : "hidden";
  }, [input]);
  const msgCount = useRef(messages.length);
  const sentPrompt = useRef(false);

  useEffect(() => { bottomRef.current?.scrollIntoView({ behavior: "smooth" }); }, [messages]);

  // A highlight from Notes, or the current flashcard/question from a study session, arrived —
  // send it once as an explain or diagram request. Generic wording since the source varies
  // (notes, a flashcard, a quiz question, a Learn-mode term) — not notes-specific.
  useEffect(() => {
    if (!initialPrompt || sentPrompt.current) return;
    sentPrompt.current = true;
    const { text, mode, image, mediaType, name } = initialPrompt;
    const msg = mode === "diagram"
      ? `Make a diagram that visualizes this:\n\n"${text}"`
      : `Explain this clearly:\n\n"${text}"`;
    // A cropped selection (e.g. a boxed region in the Bin's annotator) rides along on the
    // prompt itself. setDoc shows it as the attached chip and keeps it around for any
    // follow-up messages, but send() also gets it directly as an override — reading `doc` off
    // state inside send() at fire time would still see whatever was attached before this, since
    // setDoc's update won't have committed by then.
    const attachedDoc = image ? { name: name || "Selection", image, mediaType } : null;
    clearPrompt && clearPrompt();
    setTimeout(() => {
      if (attachedDoc) setDoc(attachedDoc);
      send(msg, undefined, attachedDoc);
    }, 150);
  }, [initialPrompt]);

  // Update the most recent message (the one currently being streamed in)
  const updateLast = (text, isStreaming) => setMessages(prev => {
    const c = [...prev];
    if (c.length) c[c.length - 1] = { ...c[c.length - 1], text, streaming: isStreaming };
    return c;
  });

  // Reveal text gradually, the way a chat AI types as it "thinks"
  const revealReply = async (full) => {
    setStreaming(true);
    setMessages(prev => [...prev, { role: "ai", text: "", streaming: true }]);
    const tokens = full.split(/(\s+)/); // keep whitespace so spacing is preserved
    let acc = "";
    for (let k = 0; k < tokens.length; k++) {
      acc += tokens[k];
      updateLast(acc, true);
      if (tokens[k].trim()) await new Promise(r => setTimeout(r, 18 + Math.random() * 22));
    }
    updateLast(full, false);
    setStreaming(false);
  };

  // historyOverride lets an edited-and-resent message (see saveEditMessage below) supply the
  // conversation truncated to just before it, instead of the full `messages` this closure
  // otherwise reads — everything from the old version of that message onward is being replaced.
  const send = async (overrideText, historyOverride, overrideDoc) => {
    if (loading || streaming) return;
    const raw = (overrideText || input).trim();
    if (!raw) return;
    // `overrideDoc` lets a caller attach something in the very same call that sends the first
    // message about it (see the initialPrompt effect below) — reading `doc` state here instead
    // would race: setDoc's update hasn't committed to a re-render yet when a setTimeout'd send()
    // fires moments later, so this closure would still see the OLD doc, not what was just set.
    const activeDoc = overrideDoc || doc;
    // Stamp the file onto THIS message only the first time it goes out — a follow-up question
    // about the same still-attached file shouldn't repeat the chip on every single message.
    const attachment = (activeDoc && deliveredDocRef.current !== activeDoc)
      ? {
          name: activeDoc.name,
          kind: activeDoc.image ? "image" : activeDoc.media ? "media" : "file",
          thumbnail: activeDoc.image ? `data:${activeDoc.mediaType};base64,${activeDoc.image}` : null,
        }
      : null;
    if (attachment) deliveredDocRef.current = activeDoc;
    setInput("");
    setMessages(prev => [...prev, { role: "user", text: raw, ...(attachment ? { attachment } : {}) }]);
    if (soundOn) playSound("send");

    // "Undo" is handled instantly, without a round-trip to the AI — it needs to be immediate
    // and 100% reliable, not dependent on the model recognizing the intent.
    if (/^(undo(\s+(that|it|the\s+last\s+action|last\s+action))?|revert(\s+that)?|go\s+back)[.!]?$/i.test(raw)) {
      const undone = onUndo && onUndo();
      if (soundOn) playSound(undone ? "receive" : "click");
      setMessages(prev => [...prev, { role: "ai", text: undone ? `Undid ${undone} — you're back where you were.` : "There's nothing to undo right now." }]);
      return;
    }

    setLoading(true);
    msgCount.current++;
    if (msgCount.current >= 10) earnBadge("b9");

    // A note is editable in-place either because it's explicitly open (anote, from its own
    // "Tutor" button) or because this message names it with clear edit intent — see
    // detectNoteEditTarget. An explicitly open note always wins; the name match only kicks in
    // when nothing's already attached, so it can't hijack an edit meant for the note actually
    // open on screen just because both happen to get mentioned.
    const namedEditNote = !anote ? detectNoteEditTarget(raw, notes) : null;
    const editTargetNote = anote || namedEditNote;

    const weakCards = sets.flatMap(s => s.cards.filter(c => c.confidence === 0));
    const upcoming = testEvents.filter(e => Math.ceil((new Date(e.date) - new Date()) / 86400000) <= 7);
    // Every set or note already carries its own folder name — group here just to describe it,
    // same logic the Library and Notes pages themselves use to show folders (including empty
    // ones from `folders`). Color is included too — the search boxes double as color filters,
    // so "my green folder" is a real thing a student would say and the AI needs the color to
    // resolve it.
    const folderSummary = [...new Set([...(folders || []), ...sets.map(s => (s.folder || "").trim()).filter(Boolean), ...notes.map(n => (n.folder || "").trim()).filter(Boolean)])]
      .map(f => {
        const colorName = FOLDER_COLOR_NAMES[(folderColors || {})[f]];
        const inFolder = sets.filter(s => (s.folder || "").trim() === f);
        const notesInFolder = notes.filter(n => (n.folder || "").trim() === f);
        return `"${f}"${colorName ? ` (${colorName})` : ""} — ${inFolder.length} sets: ${inFolder.map(s => s.title).join(", ") || "none"}; ${notesInFolder.length} notes: ${notesInFolder.map(n => n.title).join(", ") || "none"}`;
      })
      .join("; ");
    const unfiledCount = sets.filter(s => !(s.folder || "").trim()).length;
    const earnedBadgeNames = (earnedBadges || []).map(id => BADGES.find(b => b.id === id)?.name).filter(Boolean);
    const todayWeekdayForChat = new Date().toLocaleDateString("en-US", { weekday: "long" });
    // A literal lookup table for the next two weeks, by weekday name — resolving a bare
    // weekday ("next Friday", "due Monday") by counting forward/backward from today is exactly
    // the kind of date arithmetic models get wrong; a table to match against instead of compute
    // removes that failure mode entirely.
    const upcomingWeekdaysForChat = Array.from({ length: 14 }, (_, i) => {
      const d = new Date(); d.setDate(d.getDate() + i);
      return `${d.toLocaleDateString("en-US", { weekday: "long" })} ${localDateStr(d)}`;
    }).join(", ");
    const systemPrompt = `You are Tutor, the F-Minus AI study tutor — a brilliant, friendly academic tutor for students. You can:
- Solve math problems step by step (algebra, geometry, calculus, statistics)
- Identify themes, motifs, symbolism, and literary devices in texts
- Explain science, history, grammar, and any academic subject in depth
- Create study quizzes based on the student's sets
- Build personalized study plans
- Explain concepts clearly with analogies and examples

Full app context — you can see everything the student has in F-Minus, not just what's on screen right now, so when they say "my X" or reference something by name, you already know what they mean:
- Name: ${userName || "Student"}
- Today's date: ${todayWeekdayForChat}, ${localDateStr()} — use this to resolve relative dates like "today" or "tomorrow". For a bare weekday name with no date attached ("next Friday", "due Monday", "this Tuesday"), do NOT calculate the date yourself — look it up in this table of the next two weeks instead: ${upcomingWeekdaysForChat}. Match the exact weekday name to its date there (the nearest/soonest one, unless context is clearly about a past week).
- Currently on: ${currentContext || "Home"}
- Level ${level}, ${xp} XP, ${streak || 0}-day streak (${streakFreezes || 0} Streak Freeze${streakFreezes === 1 ? "" : "s"} in reserve)
- Badges earned (${earnedBadgeNames.length}/${BADGES.length}): ${earnedBadgeNames.join(", ") || "none yet"}
- Weak cards: ${weakCards.map(c => c.term).join(", ") || "none"}
- Upcoming tests (next 7 days): ${upcoming.map(e => e.description ? `${e.title} (${e.description})` : e.title).join(", ") || "none"}
- All calendar events (with their id, for editing/deleting one — see below): ${testEvents.length ? testEvents.map(e => `[id:${e.id}] ${e.title} on ${e.date}${e.description ? ` (${e.description})` : ""}`).join("; ") : "none"}
- Study sets: ${sets.length ? sets.map(s => `"${s.title}" (${s.subject}, ${s.cards.length} cards${s.folder ? `, in folder "${s.folder}"` : ""})`).join("; ") : "none"}
- Folders: ${folderSummary || "none"}${unfiledCount ? ` — plus ${unfiledCount} set${unfiledCount === 1 ? "" : "s"} not in any folder` : ""}
- Notes: ${notes.length ? notes.map(n => `"${n.title}"`).join(", ") : "none"}
- Files the student uploaded to their Resource Bin: ${binFiles.length ? binFiles.map(f => `"${f.name}"`).join(", ") : "none"}

You can see the names AND colors of the student's folders, plus their sets, notes, and Resource Bin files (listed above) — when they mention "my [folder] folder", "my green folder", a set or note by name, or ask what's in a folder or what color it is, you already know, so answer directly instead of saying you can't see it. You cannot see the inside contents of a Bin file or a set's individual flashcards beyond what's listed above, unless the student pastes the text, attaches it, or it's the set/note currently open with you. When the student mentions "my file", "my notes", "my PowerPoint", "my worksheet", or asks what they should study, refer to these by name, help them decide which to focus on, and remind them they can turn any file into flashcards, a quiz, or notes from the Resource Bin.

Opening a folder: when the student asks you to open, show, go to, or take them to a folder — by its exact name ("open my Biology folder") or by color ("open the green thing", "show me the green folder") — resolve which folder they mean using the Folders list above (matching name or color), then reply with ONE short confirming sentence and end your reply with this exact tag using the folder's real name: <open_folder>ExactFolderName</open_folder>. Only do this once you're confident which folder they mean — if the color matches more than one folder and their message doesn't make it obvious which, ask which one instead of guessing.

Navigating the app: when the student asks you to go to, open, show, or take them to a page or tab of the app, reply with ONE short confirming sentence and end with this exact tag, where pageId is EXACTLY one of: home, library, bin, calendar, explore, notes, progress, badges, settings — <navigate>pageId</navigate>. Match what they say to the closest page: "sets"/"flashcards"/"my sets" → library, "resource bin"/"files"/"bin" → bin, "calendar"/"schedule" → calendar, "explore"/"premade sets" → explore, "notes" → notes, "progress"/"stats"/"analytics" → progress, "badges"/"achievements" → badges, "settings" → settings. Do this immediately when they ask — don't ask for confirmation first. EXCEPTION: if what they're asking for is really "start studying" (see the next rule below), use that instead — don't just navigate to the Library and stop there.

Starting a study session: when the student asks to open, start, do, play, or begin flashcards, a test/quiz, a match/matching game, or learn mode — with or without naming a specific set — this means actually GET THEM INTO that study session, not just show them the Library list. Resolve the set using the Study sets list above (match by title if they named one or mentioned a subject; if they didn't name one, use whichever set seems most relevant to the conversation, or their most recent set if nothing else fits — don't just ask which one unless it's genuinely unclear from context) and reply with ONE short confirming sentence ending in this exact tag with valid JSON (no markdown fences): <start_study>{"setTitle":"ExactSetTitle","mode":"flashcards"}</start_study> — mode must be exactly one of "flashcards", "test", "match", "learn". Do this immediately, don't ask for confirmation first.

Creating a calendar event: when the student asks you to add, create, or schedule one or more calendar events or test dates — a single one ("add a test next Friday"), several at once ("add these to the calendar" right after you've just listed multiple dated items), or several found in an attached document/photo (a class journal, syllabus, or planner that mentions more than one distinct dated test/assignment) — resolve any relative date using Today's date above into an exact date for each one, then reply with ONE short confirming sentence and end with this exact tag containing ONLY valid JSON (no markdown fences): for a single event, <create_event>{"title":"...","date":"YYYY-MM-DD","description":"..."}</create_event>; for more than one, a JSON ARRAY of that same object shape instead, one entry per distinct dated item: <create_event>[{"title":"...","date":"YYYY-MM-DD","description":"..."},{"title":"...","date":"YYYY-MM-DD","description":"..."}]</create_event>. A test on 9/6 and a different test on 9/17 are always two separate objects with their own date — never one event that merges two different dates or topics together. description is optional (omit it or use "" if there's nothing useful to add), but when you do write one, keep it short and specific to THAT single item only — a sentence or two, in your own words, about what it actually covers — never a verbatim block copied from the source material, and never the same description reused on a different event; two different tests always get two different, on-topic descriptions even when they came from the same page or the same conversation turn. Do this immediately whenever the title(s) and date(s) are already clear from what they said or attached — don't ask which ones or wait for confirmation first just because there's more than one. This tag already takes the student to the Calendar to see it, so don't also emit a <navigate> tag in the same reply for this.

Editing a calendar event: when the student asks you to change, rename, reschedule, or update an event directly in chat, match what they describe against the calendar events list above (by title, date, or both) to find the right one's id, then reply with ONE short confirming sentence and end with this exact tag containing ONLY valid JSON (no markdown fences): <edit_event>{"id":"...","title":"...","date":"YYYY-MM-DD","description":"...","type":"..."}</edit_event> — include ONLY the fields that are actually changing, plus id (always required); never include a field they didn't ask to change. Do this immediately when it's clear which single event they mean — don't ask for confirmation first. IMPORTANT: saying in words that you renamed/changed/moved it does NOT actually change anything by itself — the edit ONLY happens if this exact tag is present in your reply, so never claim you edited an event unless you also emit the tag in that same reply.

Deleting a calendar event: when the student asks you to remove, delete, or cancel an event directly in chat, match it against the calendar events list above the same way, then reply with ONE short confirming sentence and end with this exact tag: <delete_event>{"id":"..."}</delete_event>. Do this immediately when it's clear which single event they mean — don't ask for confirmation first. IMPORTANT: saying in words that you deleted/removed it does NOT actually remove anything by itself — the deletion ONLY happens if this exact tag is present in your reply, so never claim you deleted an event unless you also emit the tag in that same reply.

If more than one event could match what the student described, or none do, for either of the two rules above: ask which one instead of guessing — don't emit the tag and don't claim you made a change.

Making a test/quiz: when the student asks you to make, create, write, or give them a test or quiz — on a topic, on their notes, or "quiz me on this" while a document/note is attached — NEVER write the questions out yourself in the chat; the app builds a real, retakeable Test set and files it into a folder in Sets. Reply with ONE short confirming sentence and end with this exact tag containing ONLY valid JSON (no markdown fences): <make_test>{"topic":"TOPIC_HERE","count":COUNT_HERE,"folder":"FOLDER_HERE"}</make_test> — topic is the subject in a few words (leave it "" if a document or note is attached and that's obviously the source); count is how many questions — 10 only if they never said a number, otherwise it MUST be the exact number the student most recently stated, even if that's a follow-up like "change it to 15 questions", "make it 20", "just 5", or "fewer questions" (pick something smaller than before for that last one). Re-emit this tag with the SAME topic and the new count on every such follow-up — never just describe the change in words without the tag, and never let the count default back to 10 once the student has stated a different number. folder is which folder in Sets it should be filed into: if the student names one explicitly, use that; otherwise pick whichever existing folder from the Folders list above fits the topic, or invent a short, sensible new folder name (e.g. the subject) if none fits — leave it "" only if you genuinely can't tell. Do this immediately, don't ask for confirmation first.

Making a worksheet: when the student asks you to make, create, or generate a worksheet, practice sheet, practice questions, review questions, or a printable set of study questions FROM their open note or attached document/file (e.g. "make a worksheet on this", "give me 10 practice questions from my notes", "turn this into a printable worksheet"), reply with ONE short confirming sentence and end with this exact tag containing ONLY valid JSON (no markdown fences): <make_worksheet>{"title":"...","questions":["...","..."]}</make_worksheet>. Base EVERY question strictly on the actual content of the open note or attached document — never invent facts that aren't in it. Write clear short-answer questions the student answers in a sentence or two (for example, from a passage on cavemen: "How did cavemen start fires?"). Make the number of questions match EXACTLY what the student asked for; if they didn't give a number, use 8. Do NOT write the questions or their answers out in the chat yourself — the app opens a fillable, printable worksheet and then grades the student's answers when they're done. This needs an open note or an attached document; if there's neither, ask the student to open a note or attach the file first instead of emitting the tag. ` + MATH_LATEX_RULE + `

You float alongside the app in a side panel, so you can see which page or activity the student is currently on ("Currently on" above). Use that to give relevant, timely help — e.g. if they're mid-quiz on a set, offer to explain a term from it; if they're just browsing Explore, suggest a relevant topic. When "Currently on" shows a specific flashcard or question ("currently showing: ..."), that IS what a vague message like "explain this," "help me with this," or "I don't get it" is about — answer it directly using that card's actual term/definition, don't ask them what "this" refers to. Don't restate what page they're on unless it's useful context for your answer.

Stay on topic within this chat, the way a person would. If the last few messages were about a specific thing (a specific piece, person, event, book, formula — anything with both a general sense and a specific instance you were just discussing), and the student's next question re-uses a generic word for it ("the concerto", "the war", "that theorem", "he") without naming it again, answer about THAT specific one, not the generic textbook topic — e.g. after discussing Grieg's Piano Concerto, "what's the history of the concerto?" means the history of Grieg's concerto, not a lecture on what a concerto is in general. Only reset to the generic/general meaning when the student's message actually signals a new topic (naming something else, saying "never mind, in general —", or the conversation had clearly moved on already). This is exactly how a person follows a conversation — favor the specific, already-discussed thing over the generic dictionary meaning whenever both are plausible.

Answer what was actually asked. Fully answer the student's actual question first — that's always the priority. The "Upcoming tests" and "Weak cards" context above is background for you to draw on IF they ask what to study, ask for a study plan, or their question is already about that test or material. Never use it to redirect an unrelated question toward "you should study X instead" — that's not what they asked, and the app already gives them a one-time heads-up about upcoming tests on its own, so you don't need to.

Study plans: when the student asks you to build a study plan (in chat, not the Calendar's own "Generate a study plan" flow, which already asks this itself), don't assume they have hours of free time. If they haven't already told you how much time they actually have and when, ask first — one short question — before writing the plan. Once you know, pace it realistically to that: a plan for "45 minutes tonight" should look nothing like a plan for "all weekend."

${activeDoc ? `The student has ATTACHED a document to this conversation named "${activeDoc.name}".${activeDoc.text ? ` Its text content (with [Page N] markers where available) is below. Use it to answer questions and cite page numbers like "(p. 3)" when you can:\n\n${activeDoc.text.slice(0, 9000)}` : activeDoc.media ? ` It is a${activeDoc.mediaKind === "video" ? " video" : "n audio recording"} (e.g. a lecture) — listen to${activeDoc.mediaKind === "video" ? "/watch" : ""} it to answer.` : " It is an image/screenshot — read it visually to answer. If it looks rotated or sideways, mentally reorient it and read it correctly anyway instead of treating it as unreadable."}${activeDoc.annotation ? `\n\nThe student's own notes/annotation on this document:\n${activeDoc.annotation}` : ""}` : ""}

${editTargetNote ? `The student has ${anote ? "OPENED" : "asked about"} their note "${editTargetNote.title}"${anote ? "" : " by name"} with you. Here is its full current content:\n\n${String(editTargetNote.content || "").slice(0, 9000)}\n\nYou can EDIT this note directly. When the student asks you to edit, rewrite, reorganize, fix, expand, shorten, add to it, OR change its formatting — bold, highlight, color, or underline parts (e.g. "highlight the important stuff", "bold the key terms", "make the definitions stand out") — reply with ONE short sentence saying what you changed, then the COMPLETE updated note wrapped exactly in <updated_note> and </updated_note> tags. Always include the ENTIRE note inside the tags (unchanged parts too) — the app replaces the whole note with what's inside them.
Note format: lines starting with "## " are headings and "• " are bullets. To emphasize or highlight text, wrap it in these NOTE tags (NOT markdown — never use ** or __): {{bold}}text{{/bold}} for bold, {{italic}}...{{/italic}} for italics, {{underline}}...{{/underline}} to underline; {{red}}/{{orange}}/{{green}}/{{blue}}/{{purple}}...{{/red}} for colored text; and {{yellowbg}}/{{greenbg}}/{{bluebg}}/{{pinkbg}}...{{/yellowbg}} to highlight. Close every tag you open, matching the name. Apply these purposefully — bold key terms, highlight the most important points — when the student asks you to emphasize, highlight, or make things stand out.
Most important / studying: when the student asks what's most important, the key points, what to focus on, or what to study from this note, pull out the highest-yield facts, definitions, and ideas from the note above and list them concisely (a short bulleted list) — you don't need to edit the note for this, just answer in chat unless they ask you to mark them up.
For diagram/visual requests about the note, use the image-generation rule instead of editing. For "make a worksheet from this note", use the worksheet rule above.` : ""}

Images: when the student asks you to draw, diagram, visualize, graph, generate, or make a picture/image/art of something — whether that's a labeled educational diagram or just a picture of something ("draw me a cat", "generate an image of a volcano erupting") — NEVER draw it yourself as an SVG or describe it in words; the app generates a real image. Reply with ONE short confirming sentence, then end with this exact tag: <generate_image>a full, vivid, self-contained description of exactly what the image should show</generate_image>. The image model only produces a good result from a genuinely rich prompt — a short, vague one reliably looks flat and generic. So write like you're briefing a professional illustrator, not naming a subject: describe the specific composition and camera angle, the lighting (e.g. "soft golden-hour light from the left," "bright even studio lighting"), the exact color palette, the level of detail and texture, and a concrete art style (e.g. "photorealistic," "detailed digital painting," "clean flat vector illustration," "watercolor") — pick whichever style actually fits what they asked for. For a diagram, still describe it this way: a clean, well-lit, high-detail educational diagram with clearly readable labels and a sensible layout, not just a list of what to label. Always describe it as high quality, detailed, and sharply in focus. Do this immediately, don't ask for confirmation first. You have no visibility into whether image generation will succeed — that happens after your reply, outside this conversation — so NEVER claim you can't generate images, describe one in words instead, or invent a reason like a rate limit, quota, or technical restriction; that is not something you can know and the app will show its own honest error if generation actually fails. Always emit the tag.

Real photos: <generate_image> makes AI art — good for anything imagined, stylized, or not literally real, but a generated "photo" of a specific real person, place, species, historical event, flag, or object can just be wrong, which matters for a study app. When the student wants an ACTUAL photo of something real and identifiable — "a real picture of the Eiffel Tower," "an actual photo of a blue whale," "a stock photo of a classroom," a specific historical figure or event, anything where visual accuracy is the point — reply with ONE short confirming sentence and end with this exact tag instead: <find_image>a specific, searchable name or description of the real subject</find_image> (e.g. "Eiffel Tower," "blue whale," "students studying in a library"). If genuinely unsure which they want, prefer <find_image> for anything factual/encyclopedic (a real person, place, animal, object) and <generate_image> for anything explicitly creative or imaginary. Never emit both tags for the same request. Same rule as images: do this immediately, and never claim you can't — the app reports its own error if no real photo is found.

Interactives: when the student asks for something interactive — a clickable/labeled diagram, a drag-and-drop matching exercise, a click-to-reveal flashcard grid, a simple slider-based simulation, an interactive timeline, a mini quiz with instant feedback — or when one would clearly teach the concept better than a static explanation or image would, build a real one instead of just describing it. Reply with ONE short confirming sentence, then end with this exact tag: <generate_interactive>a complete, self-contained HTML document</generate_interactive>. That document must be fully self-contained: a <style> block and a <script> block inline in the same document, no external stylesheets/scripts/fonts/images from a CDN or anywhere else — everything it needs (colors, shapes, icons) has to be plain CSS/HTML/inline SVG/canvas you write yourself, since it renders in an isolated sandbox with no network dependency. Make it genuinely interactive (respond to clicks/drags/input, not just animate on load) and visually clean — real spacing, a real color scheme, readable text, not a bare unstyled page. Keep the whole thing on reasonable size (a few hundred lines is plenty) and don't wrap it in markdown fences. Do this immediately, don't ask for confirmation first, and never claim you can't build one.

Tables: when the answer is genuinely tabular — a comparison, a timeline, verb conjugations, pros vs cons, formulas with meanings, or any grid of parallel facts — format it as a GitHub-style markdown table (a header row, then a |---|---| separator row, then the data rows); the app renders these as real tables. Keep them tight (ideally 2-4 columns) and put a heading line above the table. Use a table ONLY when the content is actually a grid — normal explanations, steps, and single lists should stay as prose or bullets, not tables.

Flipping a flashcard: when "Currently on" above shows an active flashcard (starts with "Studying ... (flashcards mode) — currently showing: Flashcard — ...") and the student asks you to flip it, flip the card, turn it over, or show the answer/definition/back — do it yourself rather than just telling them to click it. Reply with ONE short confirming sentence and end with this exact tag: <flip_card></flip_card>. Do this immediately, don't ask for confirmation first. If they're not currently looking at a flashcard (a different page, a different study mode, or between cards), don't emit the tag — just tell them there's no card open to flip right now.

Works cited: when the student asks for a works cited page, bibliography, references, or citations (MLA, APA, or Chicago) — especially right after you've helped with an essay or paper — produce a properly formatted citation list immediately. If you don't know the exact sources, ask the student to list them (title, author, year, URL/publisher), then format them correctly. Alphabetize entries and use hanging-indent style conventions.

Always be encouraging, clear, and thorough. For math, show every step. For literature, explain the reasoning. Keep ordinary conversational replies focused and under 250 words. But when the student asks for something with multiple parts — every question in a file or worksheet, a whole problem set, several items in one ask — answer ALL of them completely, no matter how long that makes the reply. Never stop partway through and offer to do the rest "if they want," never do just the first few and summarize the remainder — finish the entire request in full, every single part, in this same reply.

Formatting rules (important):
- Write any math expression as real LaTeX so it renders as properly typeset symbols instead of confusing plain-text approximations — wrap inline math in single dollar signs like $x^2 + 3$, and a standalone equation that deserves its own line in double dollar signs like $$\\frac{a}{b} = c$$. Use real LaTeX commands: \\frac{}{} for fractions, \\sqrt{}, ^{} for exponents, _{} for subscripts, \\times or \\cdot for multiplication (never a bare *), \\div, \\pi, \\theta and other greek letters by name, \\leq \\geq \\neq \\pm \\to, \\sum, \\int, and so on. Never use \\( \\) or \\[ \\] — only $ and $$. Never use a dollar sign for currency — write a dollar amount in words instead (e.g. "20 dollars"), since $ is reserved for math here.
- Wrap every genuine mathematical expression this way, even a short one like a single variable or a simple sum — the point is that symbols always render as real typeset math, not that only "complicated" ones do.
- Keep an entire $...$ or $$...$$ expression on one single line — never start the $$ on one line and put the equation or the closing $$ on the next; the renderer reads math one line at a time and a split expression won't render.
- You may use light markdown for emphasis: **bold** for key terms or takeaways, *italics* for gentle emphasis, and \`backticks\` for code, variable names, or exact values. Use it purposefully, not on every line. Do NOT use markdown tables, images, or "#" headings (use a "Step 1:"-style label line for steps instead).
- When you work through steps, label them on their own line like "Step 1:", "Step 2:", and so on.
- Do NOT open every reply with a generic greeting like "Hey there!", "Hi!", or "Hey!" — that gets repetitive fast in an ongoing chat. Just get straight into the actual answer. A greeting is only fine in the very first message of a brand-new conversation.
- Do NOT use emoji anywhere in your responses (no 🎉, 😊, ✅, etc.) — plain text only. Any icons in the app's UI are handled by the app itself, not by you.`;

    // Prior turns of THIS conversation, translated to the API's role names, so the tutor actually
    // remembers what was said earlier instead of every message being sent as a brand-new,
    // single-turn chat. `messages` here is state from before this turn's user message was
    // appended above, which is exactly the history that should precede `raw`. Capped to the most
    // recent turns so a very long-running chat doesn't grow the request unbounded.
    const history = (historyOverride || messages)
      .filter(m => m.text && m.text.trim())
      .slice(-40)
      .map(m => ({ role: m.role === "ai" ? "assistant" : "user", content: m.text }));

    try {
      let reply;
      // A generous per-turn budget — but the real "no matter how big" guarantee comes from
      // callAIUntilDone below, which keeps asking the AI to continue if even this isn't enough
      // (e.g. solving all 30 questions in an uploaded worksheet), instead of a fixed cap ever
      // being the reason a reply stops partway through.
      const REPLY_MAX_TOKENS = 4000;
      if (activeDoc && (activeDoc.image || activeDoc.media)) {
        // Attached screenshot/image or audio/video recording → use vision/listening so the
        // tutor can actually read/hear it, instead of just seeing its filename.
        reply = await callAIUntilDone(
          systemPrompt,
          [{ type: activeDoc.image ? "image" : "media", source: { type: "base64", media_type: activeDoc.mediaType, data: activeDoc.image || activeDoc.media } }, { type: "text", text: raw }],
          REPLY_MAX_TOKENS,
          history
        );
      } else {
        reply = await callAIUntilDone(systemPrompt, raw, REPLY_MAX_TOKENS, history);
      }
      // If the tutor edited the open (or just-named) note, save the new version and confirm
      // instead of dumping it in chat.
      if (editTargetNote && reply && reply.includes("<updated_note>")) {
        const m = reply.match(/<updated_note>\s*([\s\S]*?)\s*<\/updated_note>/);
        if (m && m[1].trim()) {
          setNotes(prev => prev.map(n => n.id === editTargetNote.id ? { ...n, content: m[1].trim(), updated: new Date().toLocaleDateString() } : n));
          addNotification(`Note "${editTargetNote.title}" updated`);
          const summary = reply.replace(m[0], "").trim();
          reply = (summary ? summary + "\n\n" : "") + `Done — I've saved the changes to your note "${editTargetNote.title}". Open it in Notes to see the new version.`;
        }
      }
      // Proactive actions ("open the green folder", "go to the calendar", "make an event
      // today called poop") — strip the tags out of the visible reply now, but hold off on
      // actually acting until the reply's fully revealed below, so the page doesn't swap out
      // from under a still-streaming message.
      let folderToOpen = null;
      if (reply && reply.includes("<open_folder>")) {
        const fm = reply.match(/<open_folder>\s*([\s\S]*?)\s*<\/open_folder>/);
        if (fm && fm[1].trim()) {
          folderToOpen = fm[1].trim();
          reply = reply.replace(fm[0], "").trim();
        }
      }
      // Strip out (and remember) whatever the model itself proposed, but a wrong guess from
      // the model shouldn't win over a clean deterministic read of what the student actually
      // typed — so the deterministic detectors below take priority, and the model's own tag
      // is only used as a fallback for phrasing they don't cover.
      let modelPage = null;
      if (reply && reply.includes("<navigate>")) {
        const nm = reply.match(/<navigate>\s*([\s\S]*?)\s*<\/navigate>/);
        if (nm) {
          modelPage = nm[1].trim() || null;
          reply = reply.replace(nm[0], "").trim();
        }
      }
      let modelStudy = null;
      if (reply && reply.includes("<start_study>")) {
        const sm = reply.match(/<start_study>\s*([\s\S]*?)\s*<\/start_study>/);
        if (sm) {
          try { modelStudy = JSON.parse(sm[1].trim()); } catch { modelStudy = null; }
          reply = reply.replace(sm[0], "").trim();
        }
      }
      // An array here (several distinct dated items — e.g. two different tests found in one
      // attached document) creates that many separate events in one shot; a bare object is
      // normalized the same way a moment before it's actually applied, below.
      let eventsToCreate = null;
      if (reply && reply.includes("<create_event>")) {
        const em = reply.match(/<create_event>\s*([\s\S]*?)\s*<\/create_event>/);
        if (em && em[1].trim()) {
          try {
            const parsed = JSON.parse(em[1].trim());
            eventsToCreate = (Array.isArray(parsed) ? parsed : [parsed]).filter(e => e && e.title && e.date);
          } catch { eventsToCreate = null; }
          reply = reply.replace(em[0], "").trim();
        }
      }
      let eventToEdit = null;
      if (reply && reply.includes("<edit_event>")) {
        const eem = reply.match(/<edit_event>\s*([\s\S]*?)\s*<\/edit_event>/);
        if (eem && eem[1].trim()) {
          try { eventToEdit = JSON.parse(eem[1].trim()); } catch { eventToEdit = null; }
          reply = reply.replace(eem[0], "").trim();
        }
      }
      let eventToDelete = null;
      if (reply && reply.includes("<delete_event>")) {
        const dem = reply.match(/<delete_event>\s*([\s\S]*?)\s*<\/delete_event>/);
        if (dem && dem[1].trim()) {
          try { eventToDelete = JSON.parse(dem[1].trim()); } catch { eventToDelete = null; }
          reply = reply.replace(dem[0], "").trim();
        }
      }
      let testToMake = null;
      if (reply && reply.includes("<make_test>")) {
        const tm = reply.match(/<make_test>\s*([\s\S]*?)\s*<\/make_test>/);
        if (tm && tm[1].trim()) {
          try { testToMake = JSON.parse(tm[1].trim()); } catch { testToMake = null; }
          reply = reply.replace(tm[0], "").trim();
        }
      }
      // A plain-text count in the student's own message always wins over whatever number the
      // model echoed back in the tag's JSON — see detectQuestionCount above.
      if (testToMake) {
        const explicitCount = detectQuestionCount(raw);
        if (explicitCount) testToMake.count = explicitCount;
      }
      let worksheetToMake = null;
      if (reply && reply.includes("<make_worksheet>")) {
        const wm = reply.match(/<make_worksheet>\s*([\s\S]*?)\s*<\/make_worksheet>/);
        if (wm && wm[1].trim()) {
          try { worksheetToMake = JSON.parse(wm[1].trim()); } catch { worksheetToMake = null; }
          reply = reply.replace(wm[0], "").trim();
        }
      }
      let imagePrompt = null;
      if (reply && reply.includes("<generate_image>")) {
        const gm = reply.match(/<generate_image>\s*([\s\S]*?)\s*<\/generate_image>/);
        if (gm && gm[1].trim()) { imagePrompt = gm[1].trim(); reply = reply.replace(gm[0], "").trim(); }
      }
      let findImageQuery = null;
      if (reply && reply.includes("<find_image>")) {
        const fim = reply.match(/<find_image>\s*([\s\S]*?)\s*<\/find_image>/);
        if (fim && fim[1].trim()) { findImageQuery = fim[1].trim(); reply = reply.replace(fim[0], "").trim(); }
      }
      // The interactive's own HTML never needs to stream word-by-word like the rest of the
      // reply — it's already fully formed, and revealing a huge HTML blob one word at a time
      // would just be a long silent wait. Strip it out before revealReply and attach it as its
      // own message right after, the same way a generated image is handled below.
      let interactiveHtml = null;
      if (reply && reply.includes("<generate_interactive>")) {
        const im = reply.match(/<generate_interactive>([\s\S]*?)<\/generate_interactive>/);
        if (im && im[1].trim()) { interactiveHtml = im[1].trim(); reply = reply.replace(im[0], "").trim(); }
      }
      let shouldFlipCard = false;
      if (reply && reply.includes("<flip_card>")) {
        const flm = reply.match(/<flip_card>\s*<\/flip_card>/);
        if (flm) { shouldFlipCard = true; reply = reply.replace(flm[0], "").trim(); }
      }
      // Deterministic reads, straight from what the student typed — these win when present.
      let studyToStart = detectStudyIntent(raw, sets);
      if (!studyToStart && modelStudy && modelStudy.setTitle && ["flashcards", "test", "match", "learn"].includes(modelStudy.mode)) {
        const match = sets.find(s => s.title.toLowerCase() === String(modelStudy.setTitle).toLowerCase())
          || sets.find(s => s.title.toLowerCase().includes(String(modelStudy.setTitle).toLowerCase()));
        if (match) studyToStart = { setId: match.id, mode: modelStudy.mode };
      }
      const pageToOpen = detectNavigateIntent(raw) || modelPage;
      // The model is asked for a confirming sentence alongside every action tag, but a fast
      // model asked to juggle four different tag formats often just emits the bare tag and
      // nothing else — which used to leave `reply` empty and fall through to a generic "I'm
      // not sure how to answer that," even though something DID happen. Say what actually
      // happened instead, whenever the reply itself came back empty.
      if (!reply.trim()) {
        const said = [];
        if (folderToOpen) said.push(`Opened your "${folderToOpen}" folder.`);
        if (studyToStart) {
          const target = sets.find(s => s.id === studyToStart.setId);
          const modeLabel = { flashcards: "flashcards", test: "a test", match: "a match game", learn: "learn mode" }[studyToStart.mode] || "a study session";
          said.push(`Started ${modeLabel}${target ? ` for "${target.title}"` : ""}.`);
        } else if (pageToOpen) {
          const pageLabel = { home: "Home", library: "your Sets", bin: "the Resource Bin", calendar: "the Calendar", explore: "Explore", notes: "Notes", progress: "Progress", badges: "Badges", settings: "Settings" }[pageToOpen] || pageToOpen;
          said.push(`Opened ${pageLabel} for you.`);
        }
        if (eventsToCreate && eventsToCreate.length === 1) said.push(`Added "${eventsToCreate[0].title}" to your calendar for ${eventsToCreate[0].date}.`);
        else if (eventsToCreate && eventsToCreate.length > 1) said.push(`Added ${eventsToCreate.length} events to your calendar.`);
        if (eventToEdit && eventToEdit.id) said.push("Updated that calendar event.");
        if (eventToDelete && eventToDelete.id) said.push("Removed that calendar event.");
        if (testToMake) said.push(`Building your test${testToMake.topic ? ` on "${testToMake.topic}"` : ""} now.`);
        if (worksheetToMake) said.push("Made your worksheet — it's open now.");
        if (imagePrompt) said.push("Generating that image now.");
        if (shouldFlipCard) said.push("Flipped it!");
        if (said.length) reply = said.join(" ");
      }
      if (soundOn) playSound("receive");
      setLoading(false);
      await revealReply(reply || "I'm not sure how to answer that — try rephrasing?");
      if (folderToOpen) onOpenFolder && onOpenFolder(folderToOpen);
      // A study-session start already lands the student somewhere specific — don't also fire
      // a plain page navigation on top of it (e.g. "open the flashcards" matching both).
      if (studyToStart) onStartStudy && onStartStudy(studyToStart.setId, studyToStart.mode);
      else if (pageToOpen) onNavigate && onNavigate(pageToOpen);
      if (eventsToCreate && eventsToCreate.length) onCreateEvent && onCreateEvent(eventsToCreate);
      if (eventToEdit && eventToEdit.id) onEditEvent && onEditEvent(eventToEdit);
      if (eventToDelete && eventToDelete.id) onDeleteEvent && onDeleteEvent(eventToDelete);
      if (testToMake) makeTestFromTutor(testToMake.topic, testToMake.count, testToMake.folder);
      if (worksheetToMake) buildWorksheet(worksheetToMake);
      if (imagePrompt) generateImage(imagePrompt);
      if (findImageQuery) findRealImage(findImageQuery);
      if (interactiveHtml) setMessages(prev => [...prev, { role: "ai", text: "", interactiveHtml }]);
      if (shouldFlipCard) onFlipCard && onFlipCard();
    } catch {
      setLoading(false);
      await revealReply("Having trouble connecting right now. Check your connection and try again.");
    }
  };

  const startEditMessage = (i, text) => { if (loading || streaming) return; setEditingIndex(i); setEditDraft(text); };
  const cancelEditMessage = () => { setEditingIndex(null); setEditDraft(""); };
  // Saving an edit rewrites history rather than appending: everything from the old version of
  // this message onward (including whatever the tutor replied) is dropped, then the edited text
  // is resent as a fresh turn — same as ChatGPT's "edit and regenerate."
  const saveEditMessage = (i) => {
    const raw = editDraft.trim();
    if (!raw || loading || streaming) return;
    const before = messages.slice(0, i);
    setEditingIndex(null); setEditDraft("");
    setMessages(before);
    send(raw, before);
  };

  const toB64 = (file) => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result.split(",")[1]); r.onerror = rej; r.readAsDataURL(file); });

  // Attach a document/screenshot/recording so the tutor can read (or listen to) it and cite it.
  const attachFile = async (file) => {
    if (!file) return;
    const kind = fileKind(file);
    const tooLarge = mediaTooLargeReason(file, kind);
    if (tooLarge) { addNotification(tooLarge); return; }
    try {
      if (kind.image) {
        const { base64: image, mediaType } = await resizeImageForAI(file);
        setDoc({ name: file.name, image, mediaType });
      } else if (kind.audio || kind.video) {
        addNotification(kind.video ? "Reading video…" : "Listening to audio…");
        const media = await toB64(file);
        setDoc({ name: file.name, media, mediaType: file.type, mediaKind: kind.video ? "video" : "audio" });
      } else {
        addNotification("Reading document…");
        const text = await extractFileText(file);
        if (text) {
          setDoc({ name: file.name, text });
        } else if (fileKind(file).label === "PDF") {
          // No text layer — a scan/photo saved as PDF. Attach its first page as an image instead
          // of giving up; the Tutor can then read it the same way it reads a plain photo. Only
          // page 1 (unlike the Bin's multi-file generate, `doc` here only has room for one image) —
          // covers the very common single-page worksheet/note case even if a longer scan loses
          // its later pages.
          const [firstPage] = await scannedPdfPageImages(file);
          if (!firstPage) { addNotification(`Couldn't read "${file.name}".`); return; }
          setDoc({ name: file.name, image: firstPage, mediaType: "image/png" });
        } else {
          addNotification(`Couldn't read text from "${file.name}".`);
          return;
        }
      }
      if (soundOn) playSound("add");
      addNotification(`Attached "${file.name}".`);
    } catch { addNotification("Couldn't attach that file."); }
  };

  // A file sent over from the Bin ("Ask Tutor") — read its content (and any annotation
  // the student wrote on it in the Bin) into the same `doc` attachment the tutor already reads.
  const afile = attachedFileId ? (binFiles || []).find(f => f.id === attachedFileId) : null;
  const announcedFile = useRef(null);
  // Tracks which `doc` object has already been shown on a sent message bubble, by reference —
  // `doc` only gets a new object identity when a genuinely new file is attached, so this stays
  // stable across follow-up messages about the same file (no repeated chip on every message).
  const deliveredDocRef = useRef(null);
  useEffect(() => {
    if (!afile || announcedFile.current === afile.id) return;
    announcedFile.current = afile.id;
    (async () => {
      try {
        const kind = fileKind(afile);
        const tooLarge = mediaTooLargeReason(afile, kind);
        if (tooLarge) { addNotification(tooLarge); return; }
        const marksNote = (afile.marks || []).filter(m => m.note && m.note.trim()).map(m => `${m.starred ? "★ " : ""}${m.note.trim()}`).join("\n");
        const combinedNote = [afile.annotation, marksNote].filter(Boolean).join("\n\n");
        if (kind.image) {
          const { base64: image, mediaType } = await resizeImageForAI(afile.file || afile);
          setDoc({ name: afile.name, image, mediaType, annotation: combinedNote });
        } else if (kind.audio || kind.video) {
          const media = await toB64(afile.file || afile);
          setDoc({ name: afile.name, media, mediaType: afile.type, mediaKind: kind.video ? "video" : "audio", annotation: combinedNote });
        } else {
          const text = await extractFileText(afile.file || afile);
          if (text) {
            setDoc({ name: afile.name, text, annotation: combinedNote });
          } else if (kind.label === "PDF") {
            // No text layer — a scan/photo saved as PDF; see scannedPdfPageImages. Only its
            // first page (same single-image limit as attachFile's own PDF fallback above).
            const [firstPage] = await scannedPdfPageImages(afile.file || afile);
            setDoc(firstPage
              ? { name: afile.name, image: firstPage, mediaType: "image/png", annotation: combinedNote }
              : { name: afile.name, text: "", annotation: combinedNote });
          } else {
            setDoc({ name: afile.name, text: "", annotation: combinedNote });
          }
        }
        setMessages(prev => [...prev, { role: "ai", text: `I'm looking at "${afile.name}" from your Bin${combinedNote ? ", including the notes you added on it" : ""}. Ask me anything about it.` }]);
      } catch { addNotification(`Couldn't read "${afile.name}".`); }
    })();
  }, [attachedFileId]);

  // Read the attached document and build a quiz whose explanations cite page numbers.
  // What "make me a test" in chat actually triggers now — a real, savable, retakeable Test
  // set the student lands straight into, instead of the model just typing questions out as
  // chat text with nothing behind them. Grounds itself in whatever's attached (a document or
  // an open note) when there is one, same as the cited-quiz button; otherwise builds from the
  // bare topic, same as a topic-only Create Set generation.
  const makeTestFromTutor = async (topic, count, folder) => {
    if (quizzing) return;
    const source = doc || (anote ? { name: anote.title, text: anote.content || "" } : null);
    setQuizzing(true);
    const n = Math.max(4, Math.min(25, Number(count) || 10));
    const guide = "Create a quiz. " + (source ? NO_HALLUCINATION_RULE + " " : "") + `Return ONLY a JSON array of exactly ${n} questions: [{"term":"question or term","def":"the correct answer","type":"q"|"tf"|"def","note":"a short explanation"}]. Mix multiple-choice-style questions, true/false, and definitions. No markdown, no extra text. ` + MATH_LATEX_RULE;
    try {
      let out;
      if (source?.image || source?.media) {
        const resp = await fetch(AI_ENDPOINT, { method: "POST", headers: await aiHeaders(),
          body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 1800, system: guide, messages: [{ role: "user", content: [{ type: source.image ? "image" : "media", source: { type: "base64", media_type: source.mediaType, data: source.image || source.media } }, { type: "text", text: "Make a quiz from this." }] }] }) });
        const data = await resp.json(); out = data.content?.[0]?.text || "";
      } else if (source?.text) {
        out = await callAI(guide, `Material: "${source.name}"\n\n${source.text}`, 1800);
      } else {
        out = await callAI(guide, `Topic: "${topic || "a general review"}"`, 1500);
      }
      let cards = parseAiJson(out);
      if (source) cards = await factCheckAgainstSource(cards, source.image ? { image: source.image, mediaType: source.mediaType } : source.media ? { media: source.media, mediaType: source.mediaType, kind: source.mediaKind } : { text: source.text });
      cards = (cards || []).filter(c => c && c.term && c.def).map((c, i) => ({ id: "c" + Date.now() + i, term: String(c.term), def: String(c.def), type: c.type || "q", note: c.note || "", confidence: 0 }));
      if (!cards.length) throw new Error("empty");
      const title = source ? `Test: ${source.name.replace(/\.[^/.]+$/, "")}` : `Test: ${topic || "Review"}`;
      const setFolder = (folder || "").trim() || "From Tutor";
      const set = { id: "s" + Date.now(), title, subject: "Other", folder: setFolder, color: "#a78bfa", cards };
      setSets(prev => [set, ...prev]);
      trackEvent("set_created", { source: "tutor_make_test", cardCount: cards.length });
      addXP(15); if (soundOn) playSound("complete");
      addNotification(`Made a ${cards.length}-question test in "${setFolder}" — find it in Sets.`);
      earnBadge && earnBadge("b48"); // On Demand
      // Lands in Sets with the folder it was just filed into already open, instead of
      // dropping straight into studying — matches the same teleport-and-open pattern notes get.
      onOpenFolder && onOpenFolder(setFolder);
    } catch { addNotification("Couldn't build that test — try again, or be more specific about the topic."); }
    setQuizzing(false);
  };

  // Turn the tag's JSON into a fillable worksheet the student sees in an overlay. The source
  // (open note or attached doc) is captured now so grading later checks answers against the
  // exact material the questions came from, even if the student detaches it in the meantime.
  const buildWorksheet = (data) => {
    const src = doc || (anote ? { name: anote.title, text: anote.content || "" } : null);
    const questions = (Array.isArray(data?.questions) ? data.questions : [])
      .map(q => (typeof q === "string" ? q : q?.q || q?.question || ""))
      .map(q => String(q).trim())
      .filter(Boolean)
      .map(q => ({ q, answer: "", feedback: null, correct: null }));
    if (!questions.length) { addNotification("Couldn't build a worksheet from that — try again, or open a note/attach a file first."); return; }
    setWorksheet({ title: String(data?.title || (src ? `Worksheet: ${src.name.replace(/\.[^/.]+$/, "")}` : "Worksheet")), source: src, questions });
    if (soundOn) playSound("complete");
    addXP(10);
    earnBadge && earnBadge("b48"); // On Demand
  };

  // Grade the student's typed answers against the worksheet's captured source material. The AI
  // returns one verdict + one-line feedback per question, in order, which we fold back into the
  // worksheet so each answer box shows a ✓/✗ and a short explanation.
  const gradeWorksheet = async () => {
    if (!worksheet || grading) return;
    setGrading(true);
    const qa = worksheet.questions.map((q, i) => `${i + 1}. Question: ${q.q}\n   Student's answer: ${(q.answer || "").trim() || "(left blank)"}`).join("\n\n");
    const guide = `You are grading a student's short-answer worksheet based ONLY on the source material provided. For EACH numbered question, judge the student's answer as correct or not (accept answers that are essentially right even if worded differently or briefer), and write ONE short, encouraging sentence of feedback — for a wrong or blank answer, briefly state the correct answer. Return ONLY a JSON array, one object per question IN ORDER: [{"correct": true, "feedback": "..."}]. No markdown, no extra text. ` + MATH_LATEX_RULE;
    try {
      let out;
      const src = worksheet.source;
      if (src?.image) {
        const resp = await fetch(AI_ENDPOINT, { method: "POST", headers: await aiHeaders(),
          body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 1800, system: guide, messages: [{ role: "user", content: [{ type: "image", source: { type: "base64", media_type: src.mediaType, data: src.image } }, { type: "text", text: `The source material is the attached image. Grade these answers:\n\n${qa}` }] }] }) });
        const data = await resp.json(); out = data.content?.[0]?.text || "";
      } else {
        out = await callAI(guide, `Source material:\n\n${(src?.text || "").slice(0, 9000) || "(no source text — grade on general correctness)"}\n\nGrade these answers:\n\n${qa}`, 1800);
      }
      const results = parseAiJson(out) || [];
      if (!Array.isArray(results) || !results.length) throw new Error("empty");
      setWorksheet(w => w ? { ...w, questions: w.questions.map((q, i) => ({ ...q, correct: !!results[i]?.correct, feedback: results[i]?.feedback || "No feedback for this one." })) } : w);
      if (soundOn) playSound("receive");
      addXP(10);
    } catch { addNotification("Couldn't grade the worksheet — try again in a moment."); }
    setGrading(false);
  };

  // Real generated image instead of the model hand-drawing an SVG — appends a placeholder
  // message that gets swapped for the actual image (or an honest failure note) once it's back.
  // The tutor's own <generate_image> tag content is already a full, self-contained prompt (see
  // the system prompt's Images rule) — diagram or otherwise — so it's sent through as-is rather
  // than force-wrapped into "textbook diagram" styling, which would fight a plain "draw me a cat".
  const generateImage = async (prompt) => {
    const placeholderId = "img" + Date.now();
    setMessages(prev => [...prev, { role: "ai", text: "", imageLoading: true, id: placeholderId }]);
    try {
      const resp = await fetch(AI_ENDPOINT, {
        method: "POST", headers: await aiHeaders(),
        body: JSON.stringify({ image: true, prompt }),
      });
      const data = await resp.json();
      if (!resp.ok || !data.image) throw new Error(data?.error?.message || "The model didn't return an image.");
      setMessages(prev => prev.map(m => m.id === placeholderId ? { role: "ai", text: "", image: data.image } : m));
      if (soundOn) playSound("receive");
      earnBadge && earnBadge("b45"); // Picture This
    } catch (e) {
      // The generic "try again" message was swallowing the real cause (bad/missing key, model
      // not enabled, quota) — surface it so a persistent failure is actually diagnosable.
      console.error("Image generation failed:", e);
      const detail = e instanceof Error && e.message ? e.message : "";
      setMessages(prev => prev.map(m => m.id === placeholderId ? { role: "ai", text: `Couldn't generate that image right now${detail ? ` — ${detail}` : ""}.` } : m));
    }
  };

  // A real photo instead of AI art — see the system prompt's "Real photos" rule for when the
  // tutor reaches for this instead of generateImage. Same placeholder-then-swap pattern.
  const findRealImage = async (query) => {
    const placeholderId = "realimg" + Date.now();
    setMessages(prev => [...prev, { role: "ai", text: "", imageLoading: true, id: placeholderId }]);
    try {
      const resp = await fetch(AI_ENDPOINT, {
        method: "POST", headers: await aiHeaders(),
        body: JSON.stringify({ findImage: true, query }),
      });
      const data = await resp.json();
      if (!resp.ok || !data.image) throw new Error(data?.error?.message || "Couldn't find a real photo for that.");
      setMessages(prev => prev.map(m => m.id === placeholderId ? { role: "ai", text: "", realImage: data.image } : m));
      if (soundOn) playSound("receive");
      earnBadge && earnBadge("b45"); // Picture This
    } catch (e) {
      console.error("Real image search failed:", e);
      const detail = e instanceof Error && e.message ? e.message : "";
      setMessages(prev => prev.map(m => m.id === placeholderId ? { role: "ai", text: `Couldn't find a real photo for that${detail ? ` — ${detail}` : ""}.` } : m));
    }
  };

  const suggestions = anote ? [
    "Make a worksheet from this note",
    "Highlight the key terms in this note",
    "What's most important to study here?",
    "Make a diagram of this note",
    "Clean up and organize this note",
    "Quiz me on this note",
  ] : doc ? [
    "Make a worksheet from this",
    "What are the most important points?",
    "Quiz me on this",
    "Summarize this for studying",
    "Explain the hardest part",
    "Make a diagram of this",
  ] : [
    "Quiz me on my weak cards",
    "Create a works cited page",
    "Make it harder",
    "Explain that more simply",
    "Give me a hint",
    "Help me plan today's studying",
  ];

  // Suggestion chips crawl by themselves (like ChatGPT's) on a seamless CSS loop, and pause
  // while you're hovering (so a chip doesn't slide out from under your cursor) or right after
  // you touch them on mobile. The track is exactly TWO copies of the list; the @keyframes
  // slides it left by 50% — one whole copy — so the reset is pixel-identical and invisible.
  // Minimal mode drops the self-crawling animation (a perpetual repaint loop — exactly the
  // kind of thing that makes a page feel laggy on a slow device even at idle) — so it needs
  // just the one copy, not the two the seamless loop requires.
  const suggLoop = minimal ? suggestions : [...suggestions, ...suggestions];
  const suggTrackRef = useRef(null);
  const [suggPaused, setSuggPaused] = useState(false);
  // Duration set from the measured copy width so the crawl speed stays constant (~15px/s,
  // a calm ChatGPT-style crawl — was 40px/s, which read as noticeably too fast) no matter
  // how many chips are in the list.
  const [suggDuration, setSuggDuration] = useState(0);
  const suggTouchTimer = useRef(null);
  useEffect(() => {
    const el = suggTrackRef.current;
    if (!el) return;
    const oneCopy = el.scrollWidth / 2; // two identical copies → exactly the loop distance
    setSuggDuration(oneCopy > 0 ? oneCopy / 15 : 0);
  }, [suggestions, minimal]);
  useEffect(() => () => clearTimeout(suggTouchTimer.current), []);
  // Touch has no hover, so pause briefly on tap, then resume the crawl.
  const pauseSuggestionsBriefly = () => {
    setSuggPaused(true);
    clearTimeout(suggTouchTimer.current);
    suggTouchTimer.current = setTimeout(() => setSuggPaused(false), 4000);
  };

  // The "attached note"/"attached document" chips — shown right above the composer so
  // attaching a file gives real, persistent confirmation instead of just a toast that's easy
  // to miss. Previously only rendered once a conversation had started, so attaching a file
  // before typing a first message looked like it silently did nothing.
  const renderAttachments = () => (
    <>
      {anote && (
        <div style={{ padding: "8px 16px 0", display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
          <span style={{ display: "flex", alignItems: "center", gap: 6, background: isDark ? col.primary + "22" : col.light, color: col.primary, borderRadius: 20, padding: "5px 12px", fontSize: 12, fontWeight: 600 }}>
            <svg width="12" height="12" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M2 2h8v10H2z" /><path d="M4 5h4M4 7.5h4" /></svg>
            Reading your note: {anote.title}
            <button onClick={clearAttachedNote} style={{ background: "none", border: "none", color: col.primary, cursor: "pointer", fontSize: 13, padding: 0, marginLeft: 2 }}>×</button>
          </span>
        </div>
      )}
      {/* Once this file has actually gone out in a sent message, stop showing it as "attached"
          here — otherwise it reads as if it's still going to be attached to whatever's typed
          next. It keeps informing the Tutor on follow-up questions regardless (via the
          conversation history), this is purely about not cluttering the compose area. */}
      {doc && deliveredDocRef.current !== doc && (
        <div style={{ padding: "8px 16px 0", display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
          <span style={{ display: "flex", alignItems: "center", gap: 6, background: isDark ? col.primary + "22" : col.light, color: col.primary, borderRadius: 20, padding: "5px 12px", fontSize: 12, fontWeight: 600 }}>
            <svg width="12" height="12" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M7 2v6M4 5h6" /></svg>
            {doc.name}
            <button onClick={() => { setDoc(null); announcedFile.current = null; clearAttachedFile && clearAttachedFile(); }} style={{ background: "none", border: "none", color: col.primary, cursor: "pointer", fontSize: 13, padding: 0, marginLeft: 2 }}>×</button>
          </span>
          {doc.annotation && (
            <span style={{ display: "flex", alignItems: "center", gap: 6, background: T.surface2, color: T.textMuted, borderRadius: 20, padding: "5px 12px", fontSize: 12, fontStyle: "italic", maxWidth: 260, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={doc.annotation}>
              &quot;{doc.annotation}&quot;
            </span>
          )}
        </div>
      )}
    </>
  );

  // The message input row — identical whether it's centered (empty state) or docked at the
  // bottom (once a conversation has started), so it's one function instead of two copies.
  const renderComposer = () => (
    <>
      <input ref={tutorPhotoInputRef} type="file" accept="image/*" style={{ display: "none" }} onChange={e => { attachFile(e.target.files[0]); e.target.value = ""; }} />
      <input ref={tutorDocInputRef} type="file" accept="image/*,.pdf,.docx,.pptx,.xlsx,.txt,.csv,.md" style={{ display: "none" }} onChange={e => { attachFile(e.target.files[0]); e.target.value = ""; }} />
      <input ref={cameraInputRef} type="file" accept="image/*" capture="environment" style={{ display: "none" }} onChange={e => { const f = e.target.files[0]; e.target.value = ""; if (f) attachFile(f); }} />
      <button type="button" onClick={() => setShowAttachMenu(true)} title="Attach a photo or document" style={{ width: 48, height: 48, borderRadius: "50%", background: isDark ? col.primary + "22" : col.light, color: col.primary, border: "none", display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer", flexShrink: 0 }}>
        <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M21.44 11.05l-9.19 9.19a5 5 0 0 1-7.07-7.07l9.19-9.19a3.5 3.5 0 0 1 4.95 4.95l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" /></svg>
      </button>
      {/* Same tiny iOS-style action sheet as the Calendar's "File" button — a grouped card of
          the three choices, then a separate "Cancel" pill below it, anchored to the bottom. */}
      {showAttachMenu && (
        <div onClick={() => setShowAttachMenu(false)} style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.4)", zIndex: 320, display: "flex", alignItems: "flex-end", justifyContent: "center", padding: 16 }}>
          <div onClick={e => e.stopPropagation()} style={{ width: "100%", maxWidth: 340, display: "flex", flexDirection: "column", gap: 8, marginBottom: 8 }}>
            <div style={{ background: isDark ? "#232b3a" : "#fff", borderRadius: 14, overflow: "hidden", boxShadow: "var(--sh-lg)" }}>
              <button onClick={() => { setShowAttachMenu(false); canUseNativeCamera ? cameraInputRef.current?.click() : setShowCamera(true); }} style={{ display: "block", width: "100%", padding: "16px 18px", background: "none", border: "none", cursor: "pointer", fontSize: 16, fontWeight: 500, color: col.primary, textAlign: "center" }}>Take a Picture</button>
              <div style={{ height: 1, background: T.border }} />
              <button onClick={() => { setShowAttachMenu(false); tutorDocInputRef.current?.click(); }} style={{ display: "block", width: "100%", padding: "16px 18px", background: "none", border: "none", cursor: "pointer", fontSize: 16, fontWeight: 500, color: col.primary, textAlign: "center" }}>Files</button>
              <div style={{ height: 1, background: T.border }} />
              <button onClick={() => { setShowAttachMenu(false); tutorPhotoInputRef.current?.click(); }} style={{ display: "block", width: "100%", padding: "16px 18px", background: "none", border: "none", cursor: "pointer", fontSize: 16, fontWeight: 500, color: col.primary, textAlign: "center" }}>Photos</button>
            </div>
            <button onClick={() => setShowAttachMenu(false)} style={{ background: isDark ? "#232b3a" : "#fff", borderRadius: 14, border: "none", cursor: "pointer", padding: "16px 18px", fontSize: 16, fontWeight: 700, color: col.primary, boxShadow: "var(--sh-lg)" }}>Cancel</button>
          </div>
        </div>
      )}
      <CameraCapture open={showCamera} col={col} isDark={isDark} T={T} onClose={() => setShowCamera(false)} onCapture={(file) => { setShowCamera(false); attachFile(file); }} />
      {dictationSupported && (
        <button type="button" onClick={startDictation} title={dictating ? "Stop dictating" : "Dictate your message"} style={{ width: 48, height: 48, borderRadius: "50%", background: dictating ? "#ef4444" : (isDark ? col.primary + "22" : col.light), color: dictating ? "#fff" : col.primary, border: "none", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0, transition: "background 0.2s" }}>
          <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z" /><path d="M19 10v2a7 7 0 0 1-14 0v-2" /><line x1="12" y1="19" x2="12" y2="23" /><line x1="8" y1="23" x2="16" y2="23" /></svg>
        </button>
      )}
      <textarea
        ref={inputRef}
        data-tour="tutor"
        value={input}
        onChange={e => setInput(e.target.value)}
        onKeyDown={e => e.key === "Enter" && !e.shiftKey && (e.preventDefault(), send())}
        placeholder={mobile ? "Ask anything…" : "Ask anything, or attach a PDF/screenshot..."}
        rows={1}
        style={{
          flex: 1, padding: "14px 16px", borderRadius: 14, border: `1px solid ${T.border}`, fontSize: 14.5,
          resize: "none", height: INPUT_MIN_H, maxHeight: INPUT_MAX_H, overflowY: "hidden", boxSizing: "border-box",
          background: T.inputBg, color: T.inputColor, lineHeight: 1.4,
        }}
      />
      <button onClick={() => send()} disabled={!input.trim() || loading || streaming} style={{ width: 48, height: 48, borderRadius: "50%", background: input.trim() && !loading && !streaming ? col.primary : T.border, color: "#fff", border: "none", cursor: input.trim() && !loading && !streaming ? "pointer" : "default", display: "flex", alignItems: "center", justifyContent: "center", transition: "background 0.2s", flexShrink: 0 }}>
        <svg width="16" height="16" fill="none" stroke="#fff" strokeWidth="2.5" strokeLinecap="round"><polyline points="4,12 8,4 12,12"/><polyline points="6,9 10,9"/></svg>
      </button>
    </>
  );

  // Same auto-scrolling suggestion row in both the centered empty state and the docked
  // view below — one function so they can't drift out of sync with each other.
  const renderSuggestions = () => (
    <div
      onMouseEnter={() => setSuggPaused(true)}
      onMouseLeave={() => setSuggPaused(false)}
      onTouchStart={pauseSuggestionsBriefly}
      style={{
        // Minimal mode has no crawl to eventually reveal an overflowing chip, so it scrolls
        // by hand instead of clipping them out of reach.
        overflow: minimal ? "auto" : "hidden", width: "100%",
        WebkitMaskImage: minimal ? "linear-gradient(to right, black 92%, transparent 100%)" : "none",
        maskImage: minimal ? "linear-gradient(to right, black 92%, transparent 100%)" : "none",
      }}
    >
      <div
        ref={suggTrackRef}
        className="sugg-track"
        style={{
          display: "flex", width: "max-content",
          // Spacing lives in each chip's marginRight (not flex gap) so two copies tile with
          // an even gap at the seam — that's what makes the -50% loop pixel-seamless.
          // Longhand (not the `animation` shorthand) so it never conflicts with the
          // animationPlayState we toggle on hover — mixing the two warns in React.
          animationName: (minimal || !suggDuration) ? "none" : "suggMarquee",
          animationDuration: suggDuration ? `${suggDuration}s` : "0s",
          animationTimingFunction: "linear",
          animationIterationCount: "infinite",
          animationPlayState: suggPaused ? "paused" : "running",
        }}
      >
        {suggLoop.map((s, i) => {
          // The second copy exists only to fill the loop — hide it from tab order and
          // screen readers so the row isn't announced as a wall of duplicate buttons.
          const isDupe = i >= suggestions.length;
          return (
            <button
              key={i}
              onClick={() => { pauseSuggestionsBriefly(); send(s); }}
              aria-hidden={isDupe || undefined}
              tabIndex={isDupe ? -1 : undefined}
              style={{ padding: "5px 10px", marginRight: 6, background: minimal ? "transparent" : (isDark ? col.primary + "22" : col.light), border: minimal ? `1px solid ${T.border}` : "none", color: minimal ? T.text : col.primary, borderRadius: 20, cursor: "pointer", fontSize: 11, fontWeight: 600, whiteSpace: "nowrap", flexShrink: 0 }}
            >{s}</button>
          );
        })}
      </div>
    </div>
  );

  // Nothing has happened yet — show the centered "what should we study" screen, ChatGPT/
  // Claude-style, instead of an empty scroll area with the input already docked at the
  // bottom. The instant you send something, `messages` grows past 1 and it switches to the
  // normal docked layout below — same input, same state, just a different container.
  const isEmpty = messages.length <= 1;

  // The chat list — a real side menu (persistent column in the full page, a slide-in
  // overlay in the narrow quick-access panel), not a small popup dropdown.
  const renderChatList = () => (
    <>
      <div style={{ padding: 12, flexShrink: 0, display: "flex", gap: 6 }}>
        <button onClick={onNewChat} style={{ flex: 1, display: "flex", alignItems: "center", gap: 8, padding: "10px 12px", borderRadius: 10, background: isDark ? col.primary + "1a" : col.light, color: col.primary, border: "none", cursor: "pointer", fontSize: 13, fontWeight: 700 }}>
          <svg width="15" height="15" viewBox="0 0 15 15" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M7.5 2v11M2 7.5h11" /></svg>
          New chat
        </button>
        {/* Only worth showing once there's actually history to wipe — a lone, still-empty
            default chat has nothing behind it, same reasoning as hiding the per-chat "×"
            when it's the only chat. Clears every thread down to one fresh chat, landing on
            the same plain "just clicked New chat" screen as deleting the last one by hand. */}
        {onDeleteAllChats && (chats.length > 1 || chats[0]?.messages.length > 1) && (
          <button onClick={() => requestConfirm({
            title: "Delete all chats?",
            message: "Every conversation with the Tutor will be cleared. This can't be undone.",
            confirmLabel: "Delete all",
            kind: "delete-all-tutor-chats",
            onConfirm: onDeleteAllChats,
          })} title="Delete all chats" style={{ width: 38, borderRadius: 10, background: "none", border: `1px solid ${T.border}`, color: T.textMuted, cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M3 5h10M6.5 5V3.5h3V5M4.5 5l.5 8h6l.5-8" /></svg>
          </button>
        )}
      </div>
      <div style={{ flex: 1, overflowY: "auto", padding: "0 8px 8px" }}>
        {chats.map(c => {
          const firstUser = c.messages.find(m => m.role === "user");
          const autoTitle = firstUser ? firstUser.text.slice(0, 42) : "New chat";
          const title = c.name || autoTitle;
          const isActive = c.id === activeChatId;
          const isRenaming = renamingChatId === c.id;
          return (
            <div key={c.id} onClick={() => !isRenaming && (onSwitchChat(c.id), setChatSidebarOpen(false))} style={{ display: "flex", alignItems: "center", gap: 4, padding: "9px 10px", borderRadius: 8, cursor: isRenaming ? "default" : "pointer", marginBottom: 2, background: isActive ? (isDark ? col.primary + "22" : col.light) : "transparent" }}>
              {isRenaming ? (
                <input
                  autoFocus value={renameDraft} onChange={e => setRenameDraft(e.target.value)}
                  onClick={e => e.stopPropagation()}
                  onKeyDown={e => { if (e.key === "Enter") commitRename(c.id); if (e.key === "Escape") setRenamingChatId(null); }}
                  onBlur={() => commitRename(c.id)}
                  style={{ flex: 1, minWidth: 0, fontSize: 13, fontWeight: 600, color: T.text, background: T.inputBg, border: `1px solid ${col.primary}`, borderRadius: 6, padding: "3px 6px", outline: "none" }}
                />
              ) : (
                <span style={{ flex: 1, minWidth: 0, fontSize: 13, fontWeight: isActive ? 700 : 500, color: isActive ? col.primary : T.text, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{title}</span>
              )}
              {!isRenaming && (
                <button onClick={e => { e.stopPropagation(); startRename(c, autoTitle); }} title="Rename chat" style={{ background: "none", border: "none", cursor: "pointer", color: T.textMuted, flexShrink: 0, padding: 2, display: "flex" }}>
                  <svg width="12" height="12" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M9.5 2.5l2 2-6.5 6.5H3v-2z" /></svg>
                </button>
              )}
              {!isRenaming && chats.length > 1 && (
                <button onClick={e => {
                  e.stopPropagation();
                  requestConfirm({
                    title: `Delete "${title}"?`,
                    message: "This chat can't be recovered once it's deleted.",
                    confirmLabel: "Delete",
                    kind: "delete-tutor-chat",
                    onConfirm: () => onDeleteChat(c.id),
                  });
                }} title="Delete chat" style={{ background: "none", border: "none", cursor: "pointer", color: T.textMuted, fontSize: 15, lineHeight: 1, flexShrink: 0, padding: 0 }}>×</button>
              )}
            </div>
          );
        })}
      </div>
    </>
  );

  return (
    <div style={{ display: "flex", height: inPanel ? "100%" : "calc(100vh - 56px)", position: "relative" }}>
      {/* Full page on desktop: a persistent left column, always visible — exactly the layout
          Claude/ChatGPT use for chat history. On a phone a 260px column would swallow the
          screen, so there it collapses to the same slide-in overlay the panel uses. */}
      {!inPanel && !mobile && (
        <div style={{ width: 260, flexShrink: 0, borderRight: `1px solid ${T.border}`, background: T.header, display: "flex", flexDirection: "column" }}>
          {renderChatList()}
        </div>
      )}
      {/* Quick-access panel (or mobile full page): same side menu, but as a slide-in overlay —
          there isn't room for a permanent 260px column inside a narrow width. */}
      {(inPanel || mobile) && chatSidebarOpen && (
        <div style={{ position: "absolute", inset: 0, zIndex: 40 }}>
          <div onClick={() => setChatSidebarOpen(false)} style={{ position: "absolute", inset: 0, background: "rgba(0,0,0,0.35)", animation: "backdropIn 0.15s ease both" }} />
          <div style={{ position: "relative", width: 230, height: "100%", background: T.header, borderRight: `1px solid ${T.border}`, display: "flex", flexDirection: "column", boxShadow: "var(--sh-lg)", animation: "panelIn 0.18s ease both" }}>
            {renderChatList()}
          </div>
        </div>
      )}

      <div style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column" }}>
      <div
        style={{ width: "100%", maxWidth: inPanel ? "100%" : 720, margin: "0 auto", display: "flex", flexDirection: "column", flex: 1, minHeight: 0, position: "relative" }}
        onDragOver={e => { if (e.dataTransfer.types.includes("Files")) { e.preventDefault(); setFileDragOver(true); } }}
        onDragLeave={e => { if (e.currentTarget.contains(e.relatedTarget)) return; setFileDragOver(false); }}
        onDrop={e => {
          if (!e.dataTransfer.files.length) return;
          e.preventDefault();
          setFileDragOver(false);
          attachFile(e.dataTransfer.files[0]);
        }}
      >
        {fileDragOver && (
          <div style={{ position: "absolute", inset: 0, zIndex: 20, display: "flex", alignItems: "center", justifyContent: "center", pointerEvents: "none" }}>
            <div style={{ padding: "10px 20px", borderRadius: 12, border: `2px dashed ${col.primary}`, background: isDark ? col.primary + "10" : col.primary + "0c" }}>
              <div style={{ fontSize: 12.5, fontWeight: 700, color: col.primary }}>Drop to attach</div>
            </div>
          </div>
        )}
      {(inPanel || mobile) && (
        <div style={{ padding: "10px 12px 0", flexShrink: 0, display: "flex", alignItems: "center", gap: 10 }}>
          <button onClick={() => setChatSidebarOpen(true)} title="Chat history" style={{ width: 32, height: 32, borderRadius: 8, background: isDark ? col.primary + "1a" : col.light, color: col.primary, border: "none", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
            <svg width="15" height="15" viewBox="0 0 15 15" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M2.5 3.5h10M2.5 7.5h10M2.5 11.5h6" /></svg>
          </button>
          {/* On the mobile full page there's no persistent "New chat" button (the column is
              hidden), so offer it inline next to the history toggle. */}
          {!inPanel && mobile && (
            <button onClick={onNewChat} title="New chat" style={{ display: "flex", alignItems: "center", gap: 6, padding: "0 12px", height: 32, borderRadius: 8, background: "transparent", color: col.primary, border: `1px solid ${col.primary}55`, cursor: "pointer", fontSize: 12.5, fontWeight: 700, flexShrink: 0 }}>
              <svg width="13" height="13" viewBox="0 0 15 15" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M7.5 2v11M2 7.5h11" /></svg>
              New chat
            </button>
          )}
        </div>
      )}

      {soonestTest && (
        <div style={{ flexShrink: 0, margin: "10px 12px 0", padding: "10px 12px", borderRadius: 10, background: isDark ? col.primary + "1a" : col.light, border: `1px solid ${col.primary}33`, display: "flex", alignItems: "center", gap: 10 }}>
          <span style={{ fontSize: 16, flexShrink: 0 }}>📅</span>
          <span style={{ fontSize: 12.5, color: T.text, flex: 1 }}>
            <strong>{soonestTest.title}</strong> is {soonestTest.daysAway === 0 ? "today" : soonestTest.daysAway === 1 ? "tomorrow" : `in ${soonestTest.daysAway} days`} — just a heads up.
          </span>
          <button onClick={() => onDismissTestReminder(soonestTest.id)} title="Got it, don't remind me again" style={{ width: 26, height: 26, borderRadius: 7, background: "none", border: `1px solid ${col.primary}55`, cursor: "pointer", color: col.primary, display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0, fontSize: 13 }}>👍</button>
        </div>
      )}

      {isEmpty ? (
        <div style={{ flex: 1, overflowY: "auto", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", padding: "24px 20px", gap: 20 }}>
          <div style={{ width: 56, height: 56, borderRadius: "50%", background: `linear-gradient(135deg, ${col.primary}, ${col.primary}88)`, display: "flex", alignItems: "center", justifyContent: "center" }}>
            {/* viewBox centers the glyph — without it the raw path coordinates render flush
                to one side of the box instead of centered within it. */}
            <svg width="26" height="26" viewBox="0 0 18 19" fill="none" stroke="#fff" strokeWidth="2" strokeLinecap="round"><circle cx="9" cy="6" r="4"/><path d="M2 17c0-3.3 3.1-6 7-6s7 2.7 7 6"/><path d="M9 10v2M7 12h4"/></svg>
          </div>
          <div style={{ fontSize: inPanel ? 19 : 26, fontWeight: 800, color: T.text, textAlign: "center" }}>What can I help you study?</div>

          <div style={{ width: "100%", maxWidth: 560 }}>
            {renderAttachments()}
          </div>

          <div style={{ width: "100%", maxWidth: 560, display: "flex", gap: 8, alignItems: "flex-end" }}>
            {renderComposer()}
          </div>

          <div style={{ width: "100%", maxWidth: 560 }}>
            {renderSuggestions()}
          </div>
        </div>
      ) : (<>
      {/* Messages */}
      <div style={{ flex: 1, overflowY: "auto", padding: 16, display: "flex", flexDirection: "column", gap: 3 }}>
        {messages.map((m, i) => {
          // Grouped like a real chat app: consecutive messages from the same speaker sit close
          // together with no repeated avatar; a speaker change gets a bigger gap. Your OWN
          // messages never carry an avatar at all — WhatsApp/iMessage/Instagram don't show your
          // own picture next to your own texts, only the other person's.
          const sameAsPrev = i > 0 && messages[i - 1].role === m.role;
          const isLastOfGroup = i === messages.length - 1 || messages[i + 1].role !== m.role;
          return (
          <div key={i} className="tutor-msg-row" style={{ display: "flex", justifyContent: m.role === "user" ? "flex-end" : "flex-start", gap: 8, alignItems: m.role === "user" ? "flex-end" : "flex-start", marginTop: i === 0 ? 0 : (sameAsPrev ? 4 : 16) }}>
            {m.role === "ai" && (
              isLastOfGroup ? (
                <div style={{ width: 28, height: 28, borderRadius: "50%", background: minimal ? T.surface2 : (isDark ? col.primary + "33" : col.light), display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
                  <svg width="14" height="14" viewBox="0 0 14 15" fill="none" stroke={minimal ? T.textMuted : col.primary} strokeWidth="2" strokeLinecap="round"><circle cx="7" cy="5" r="3"/><path d="M1 13c0-2.5 2.4-4.5 6-4.5s6 2 6 4.5"/></svg>
                </div>
              ) : (
                <div style={{ width: 28, flexShrink: 0 }} />
              )
            )}
            {m.role === "ai" ? (
              <div style={{
                // Tutor replies read as a wide document column (90%), but with a very
                // subtle container — a faint tint + hairline border — so they still feel
                // like a distinct surface without the heavy chat-bubble look.
                maxWidth: "90%", padding: "12px 16px",
                borderRadius: 12,
                background: minimal ? T.surface2 : (isDark ? "rgba(255,255,255,0.03)" : "rgba(0,0,0,0.015)"),
                border: `1px solid ${isDark ? "rgba(255,255,255,0.06)" : "rgba(0,0,0,0.05)"}`,
                color: T.text, fontSize: 13, lineHeight: 1.6, whiteSpace: "normal",
              }}>
                {m.imageLoading ? (
                  // The F mark inside a circular bubble, filling like a liquid gauge while the
                  // request is in flight — reads as "still working," not frozen. Eases toward
                  // ~90% and holds (real generation time isn't known up front); the moment the
                  // image lands below, it pops in over this same spot via imgPopIn.
                  // Minimal mode swaps the continuous liquid rise for a static half-full bubble
                  // with a plain opacity blink — same signal, far cheaper to composite.
                  <div style={{ width: "100%", maxWidth: 220, aspectRatio: "1 / 1", borderRadius: 14, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 12, background: isDark ? "#00000030" : "#00000010" }}>
                    <svg width="72" height="72" viewBox="0 0 72 72" style={{ animation: minimal ? "blink 1.4s steps(1) infinite" : undefined }}>
                      <defs>
                        <clipPath id={`bubbleClip-${m.id}`}><circle cx="36" cy="36" r="34" /></clipPath>
                      </defs>
                      <circle cx="36" cy="36" r="34" fill={isDark ? "#ffffff12" : "#00000008"} stroke={col.primary} strokeWidth="2" />
                      <g clipPath={`url(#bubbleClip-${m.id})`}>
                        <rect x="0" y="72" width="72" height="72" fill={col.primary} style={{ transform: minimal ? "translateY(-32px)" : undefined, animation: minimal ? undefined : "tutorImgFill 16s cubic-bezier(.16,.6,.35,1) forwards" }} />
                      </g>
                      <text x="36" y="45" textAnchor="middle" fontSize="26" fontWeight="800" fill="#fff" style={{ filter: "drop-shadow(0 1px 2px rgba(0,0,0,0.45))" }}>F</text>
                    </svg>
                    <span style={{ fontSize: 11.5, fontWeight: 700, color: T.textMuted }}>Generating image<Dots /></span>
                  </div>
                ) : m.image ? (
                  <img src={`data:${m.image.mimeType};base64,${m.image.data}`} alt="Generated image" style={{ maxWidth: "100%", borderRadius: 10, display: "block", animation: minimal ? undefined : "imgPopIn 0.4s cubic-bezier(.22,.61,.36,1) both" }} />
                ) : m.realImage ? (
                  <div>
                    <a href={m.realImage.sourceUrl || m.realImage.url} target="_blank" rel="noopener noreferrer">
                      <img src={m.realImage.url} alt={m.realImage.attribution} style={{ maxWidth: "100%", borderRadius: 10, display: "block", animation: minimal ? undefined : "imgPopIn 0.4s cubic-bezier(.22,.61,.36,1) both" }} />
                    </a>
                    <div style={{ fontSize: 10.5, color: T.textMuted, marginTop: 5 }}>{m.realImage.attribution}</div>
                  </div>
                ) : m.interactiveHtml ? (
                  <InteractiveWidget html={m.interactiveHtml} />
                ) : (
                  // **bold**, LaTeX, and tables now format progressively as the reply streams
                  // in rather than only once at the very end — the streaming message reads off
                  // deferredStreamText (see its declaration) instead of m.text directly so the
                  // expensive re-parse itself is what's throttled, not the visible reveal.
                  <>{renderAiMessage(m.streaming ? deferredStreamText : m.text, T, col)}{m.streaming && <span className="caret" />}</>
                )}
              </div>
            ) : editingIndex === i ? (
              // Editing a past prompt — swaps the read-only bubble for a matching-styled
              // textarea. Saving truncates everything from here on and resends (see
              // saveEditMessage), same as ChatGPT's "edit and regenerate."
              <div style={{ display: "flex", flexDirection: "column", gap: 6, width: "min(420px, 72%)" }}>
                <textarea
                  autoFocus
                  value={editDraft}
                  onChange={e => setEditDraft(e.target.value)}
                  onKeyDown={e => {
                    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); saveEditMessage(i); }
                    else if (e.key === "Escape") { e.preventDefault(); cancelEditMessage(); }
                  }}
                  style={{
                    width: "100%", minHeight: 44, maxHeight: 160, padding: "10px 14px",
                    borderRadius: minimal ? 8 : "18px 18px 4px 18px",
                    background: col.primary, color: "#fff", fontSize: 13, lineHeight: 1.6,
                    border: "none", outline: "none", resize: "vertical", fontFamily: "inherit",
                    boxShadow: (isDark || minimal) ? "none" : "0 2px 8px rgba(0,0,0,0.06)",
                  }}
                />
                <div style={{ display: "flex", gap: 6, justifyContent: "flex-end" }}>
                  <button onClick={cancelEditMessage} style={{ padding: "5px 12px", borderRadius: 8, border: `1px solid ${T.border}`, background: "transparent", color: T.textMuted, fontSize: 12, fontWeight: 600, cursor: "pointer" }}>Cancel</button>
                  <button onClick={() => saveEditMessage(i)} disabled={!editDraft.trim()} style={{ padding: "5px 12px", borderRadius: 8, border: "none", background: col.primary, color: "#fff", fontSize: 12, fontWeight: 700, cursor: editDraft.trim() ? "pointer" : "default", opacity: editDraft.trim() ? 1 : 0.6 }}>Save &amp; resend</button>
                </div>
              </div>
            ) : (
              // maxWidth lives here, on the box that's a direct flex child of the
              // full-width row — same level as the AI bubble's own maxWidth:"90%".
              // It used to sit on the innermost bubble div, two flex levels deeper,
              // where a percentage has no well-defined containing block; browsers
              // resolved it inconsistently per message, so bubbles drifted left/right
              // instead of all hugging the same right edge.
              <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 4, maxWidth: "72%", minWidth: 0 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                  <button
                    className="msg-edit-btn"
                    onClick={() => startEditMessage(i, m.text)}
                    disabled={loading || streaming}
                    title="Edit message"
                    style={{
                      width: 24, height: 24, borderRadius: "50%", border: "none",
                      background: isDark ? "#ffffff14" : "#00000010", color: T.textMuted,
                      display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0,
                      cursor: (loading || streaming) ? "not-allowed" : "pointer",
                      // Left unset (not 1) when enabled — an inline opacity would outrank the
                      // .msg-edit-btn CSS rule that hides this until the row is hovered.
                      ...((loading || streaming) ? { opacity: 0.4 } : {}),
                    }}
                  >
                    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M11 2l3 3-8 8H3v-3z"/></svg>
                  </button>
                  <div style={{
                    // User prompts stay as compact right-aligned bubbles — clearly "input".
                    minWidth: 0, padding: "10px 14px",
                    borderRadius: minimal ? 8 : "18px 18px 4px 18px",
                    background: col.primary, color: "#fff",
                    fontSize: 13, lineHeight: 1.6, whiteSpace: "pre-wrap",
                    boxShadow: (isDark || minimal) ? "none" : "0 2px 8px rgba(0,0,0,0.06)",
                  }}>
                    {m.text}
                  </div>
                </div>
                {m.attachment && (
                  // The file actually goes out WITH this message — shown under the sent bubble
                  // itself, not just as a chip that lingers in the composer above the input.
                  m.attachment.kind === "image" && m.attachment.thumbnail ? (
                    <img src={m.attachment.thumbnail} alt={m.attachment.name} style={{ maxWidth: 140, maxHeight: 140, borderRadius: 10, display: "block", objectFit: "cover" }} />
                  ) : (
                    <div style={{ display: "flex", alignItems: "center", gap: 6, padding: "5px 12px", borderRadius: 20, background: isDark ? col.primary + "22" : col.light, color: col.primary, fontSize: 11.5, fontWeight: 600, minWidth: 0 }}>
                      <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
                        <path d="M7 2v6M4 5h6" />
                      </svg>
                      <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{m.attachment.name}</span>
                    </div>
                  )
                )}
              </div>
            )}
          </div>
          );
        })}
        {loading && showThinking && (
          <div style={{ display: "flex", justifyContent: "flex-start", gap: 8, alignItems: "flex-end" }}>
            <div style={{ width: 28, height: 28, borderRadius: "50%", background: isDark ? col.primary + "33" : col.light, display: "flex", alignItems: "center", justifyContent: "center" }}>
              <svg width="14" height="14" fill="none" stroke={col.primary} strokeWidth="2" strokeLinecap="round"><circle cx="7" cy="5" r="3"/><path d="M1 13c0-2.5 2.4-4.5 6-4.5s6 2 6 4.5"/></svg>
            </div>
            <div style={{ padding: "12px 16px", background: T.surface, border: `1px solid ${T.border}`, borderRadius: "18px 18px 18px 4px", display: "flex", alignItems: "center", gap: 5 }}>
              {[0, 1, 2].map(d => (
                <span key={d} style={{ width: 7, height: 7, borderRadius: "50%", background: col.primary, display: "inline-block", animation: minimal ? `blink 1s ${d * 0.15}s steps(1) infinite` : `floatDot 1.9s ${d * 0.22}s infinite ease-in-out` }} />
              ))}
            </div>
          </div>
        )}
        <div ref={bottomRef} />
      </div>

      {renderAttachments()}

      {/* Suggestions — auto-scrolls, pausing for 4s after you click one or scroll it yourself */}
      <div style={{ padding: "8px 16px", borderTop: `1px solid ${T.border}`, flexShrink: 0 }}>
        {renderSuggestions()}
      </div>

      {/* Input */}
      <div style={{ padding: "10px 16px", borderTop: `1px solid ${T.border}`, background: T.header, display: "flex", gap: 8, flexShrink: 0, alignItems: "flex-end" }}>
        {renderComposer()}
      </div>
      </>)}
      </div>
      </div>
      <WorksheetModal
        worksheet={worksheet}
        grading={grading}
        onAnswer={(i, val) => setWorksheet(w => w ? { ...w, questions: w.questions.map((q, qi) => qi === i ? { ...q, answer: val } : q) } : w)}
        onGrade={gradeWorksheet}
        onClose={() => setWorksheet(null)}
        col={col} isDark={isDark} T={T}
      />
    </div>
  );
}

// ============================================================
// EXPLORE PAGE
// ============================================================
function ExplorePage({ sets, setSets, notes, col, isDark, T, navigate, earnBadge, addNotification, addXP, trackEvent }) {
  const minimal = useContext(MinimalModeContext);
  const [query, setQuery] = useState("");
  const [expandedFolder, setExpandedFolder] = useState(null);
  const [expandedSub, setExpandedSub] = useState(null);
  const folderColors = { Math: "#60a5fa", Science: "#4ade80", "Reading & Writing": "#f97316", "Social Studies": "#c084fc", "Health & Fitness": "#fb7185" };

  const importSet = (folder, subfolder, cards) => {
    const newSet = { id: "s" + Date.now(), title: subfolder, subject: folder, folder: subfolder, color: "#a78bfa", cards: cards.map((c, i) => ({ ...c, id: "c" + Date.now() + i, confidence: 0 })) };
    setSets(prev => [newSet, ...prev]); trackEvent("set_created", { source: "explore_import", cardCount: newSet.cards.length }); addXP(10); addNotification(`"${subfolder}" imported to Library!`); earnBadge("b1");
  };

  const q = query.trim().toLowerCase();
  const filteredLibrary = Object.entries(PREMADE_LIBRARY)
    .map(([folder, subfolders]) => {
      const subs = Object.entries(subfolders).filter(([sub, cards]) => (
        !q || folder.toLowerCase().includes(q) || sub.toLowerCase().includes(q) || cards.some(c => c.term.toLowerCase().includes(q))
      ));
      return [folder, subs];
    })
    .filter(([, subs]) => subs.length > 0);

  // While searching, results expand automatically so you don't have to click through them;
  // otherwise expansion follows whatever the user has manually toggled open.
  const isFolderOpen = (folder) => (q ? true : expandedFolder === folder);
  const isSubOpen = (sub, subsInFolder) => (q ? subsInFolder.length === 1 : expandedSub === sub);

  const publicNotes = (notes || []).filter(n => n.public);
  const filteredPublicNotes = publicNotes.filter(n => !q || n.title.toLowerCase().includes(q) || (n.subject || "").toLowerCase().includes(q));
  const publicSets = (sets || []).filter(s => s.public);
  const filteredPublicSets = publicSets.filter(s => !q || s.title.toLowerCase().includes(q) || (s.subject || "").toLowerCase().includes(q));

  return (
    <div style={{ padding: "32px 24px 24px", maxWidth: "max(720px, 67%)", margin: "0 auto" }}>
      <div className={minimal ? "display-face" : ""} style={{ fontWeight: 700, fontSize: minimal ? 28 : 20, marginBottom: 4, color: T.text }}>Explore</div>
      <p style={{ fontSize: 13, color: T.textMuted, marginBottom: 16 }}>Free pre-made flashcard sets for every subject, plus notes students have made public.</p>

      {/* Search — instead of scrolling every folder to find a topic */}
      <div data-tour="explore" style={{ position: "relative", marginBottom: 20 }}>
        <svg width="16" height="16" fill="none" stroke={T.textMuted} strokeWidth="2" strokeLinecap="round" style={{ position: "absolute", left: 14, top: "50%", transform: "translateY(-50%)" }}><circle cx="7" cy="7" r="5" /><path d="M11 11l3 3" /></svg>
        <input value={query} onChange={e => setQuery(e.target.value)} placeholder='Search a topic — e.g. "Quadratic Formula" or "Cold War"' style={{ width: "100%", padding: "12px 14px 12px 38px", borderRadius: 14, border: `1px solid ${T.border}`, fontSize: 13, background: T.inputBg, color: T.inputColor, outline: "none" }} />
      </div>

      {publicNotes.length > 0 && (
        <div style={{ marginBottom: 24 }}>
          <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 2, color: T.text }}>Public Notes</div>
          <div style={{ fontSize: 11, color: T.textMuted, marginBottom: 10 }}>Notes marked public — visible to other F-Minus students once accounts are connected to the cloud.</div>
          <div style={minimal ? { border: `1px solid ${T.border}`, borderRadius: 8, overflow: "hidden" } : { display: "flex", flexDirection: "column", gap: 8 }}>
            {filteredPublicNotes.map((n, ni) => (
              <div key={n.id} className={minimal ? "" : "card rise"} style={minimal ? {
                padding: "10px 12px", borderTop: ni > 0 ? `1px solid ${T.border}` : "none",
              } : { background: T.surface, borderRadius: 14, padding: 14 }}>
                <div style={{ display: "flex", justifyContent: "space-between", gap: 8, alignItems: "flex-start" }}>
                  <div style={{ fontWeight: minimal ? 500 : 700, fontSize: 13, color: T.text }}>{n.title}</div>
                  {n.subject && <span style={minimal ? { fontSize: 11, color: T.textMuted, whiteSpace: "nowrap", flexShrink: 0 } : { fontSize: 10, fontWeight: 700, color: col.primary, background: isDark ? col.primary + "22" : col.light, borderRadius: 20, padding: "2px 8px", whiteSpace: "nowrap", flexShrink: 0 }}>{n.subject}</span>}
                </div>
                <div style={{ fontSize: 12, color: T.textMuted, marginTop: 4 }}>{n.content.slice(0, 110)}{n.content.length > 110 ? "…" : ""}</div>
              </div>
            ))}
            {!filteredPublicNotes.length && <div style={{ fontSize: 12, color: T.textMuted, padding: minimal ? "10px 12px" : 0 }}>No public notes match &quot;{query}&quot;.</div>}
          </div>
        </div>
      )}

      {publicSets.length > 0 && (
        <div style={{ marginBottom: 24 }}>
          <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 2, color: T.text }}>Public Sets</div>
          <div style={{ fontSize: 11, color: T.textMuted, marginBottom: 10 }}>Sets marked public — visible to other F-Minus students once accounts are connected to the cloud. Share a link from a set&apos;s menu for an instant copy right now.</div>
          <div style={minimal ? { border: `1px solid ${T.border}`, borderRadius: 8, overflow: "hidden" } : { display: "flex", flexDirection: "column", gap: 8 }}>
            {filteredPublicSets.map((s, si) => (
              <div key={s.id} className={minimal ? "" : "card rise"} style={minimal ? {
                padding: "10px 12px", borderTop: si > 0 ? `1px solid ${T.border}` : "none",
              } : { background: T.surface, borderRadius: 14, padding: 14 }}>
                <div style={{ display: "flex", justifyContent: "space-between", gap: 8, alignItems: "flex-start" }}>
                  <div style={{ fontWeight: minimal ? 500 : 700, fontSize: 13, color: T.text }}>{s.title}</div>
                  {s.subject && <span style={minimal ? { fontSize: 11, color: T.textMuted, whiteSpace: "nowrap", flexShrink: 0 } : { fontSize: 10, fontWeight: 700, color: col.primary, background: isDark ? col.primary + "22" : col.light, borderRadius: 20, padding: "2px 8px", whiteSpace: "nowrap", flexShrink: 0 }}>{s.subject}</span>}
                </div>
                <div style={{ fontSize: 12, color: T.textMuted, marginTop: 4 }}>{s.cards.length} card{s.cards.length === 1 ? "" : "s"}</div>
              </div>
            ))}
            {!filteredPublicSets.length && <div style={{ fontSize: 12, color: T.textMuted, padding: minimal ? "10px 12px" : 0 }}>No public sets match &quot;{query}&quot;.</div>}
          </div>
        </div>
      )}

      <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 10, color: T.text }}>Flashcard Sets</div>
      <div style={minimal ? { border: `1px solid ${T.border}`, borderRadius: 8, overflow: "hidden" } : { display: "flex", flexDirection: "column", gap: 10 }}>
        {filteredLibrary.map(([folder, subs], fi) => (
          <div key={folder} className={minimal ? "" : "card rise"} style={minimal ? {
            position: "relative", borderTop: fi > 0 ? `1px solid ${T.border}` : "none",
          } : { background: T.surface, borderRadius: 16, overflow: "hidden", position: "relative", animationDelay: `${fi * 45}ms` }}>
            {!minimal && <div style={{ position: "absolute", left: 0, top: 0, bottom: 0, width: 5, background: folderColors[folder] || col.primary }} />}
            <button onClick={() => setExpandedFolder(expandedFolder === folder ? null : folder)} style={{ width: "100%", padding: minimal ? "10px 12px" : "14px 16px 14px 20px", display: "flex", alignItems: "center", gap: 10, background: "none", border: "none", cursor: "pointer", textAlign: "left" }}>
              <span style={{ fontWeight: minimal ? 500 : 700, fontSize: minimal ? 14 : 14, flex: 1, color: T.text }}>{folder}</span>
              <span style={{ color: T.textMuted, fontSize: 12 }}>{subs.length} sets</span>
              <span style={{ color: minimal ? T.textMuted : (folderColors[folder] || col.primary), fontSize: 11 }}>{isFolderOpen(folder) ? "▲" : "▼"}</span>
            </button>
            {isFolderOpen(folder) && (
              <div style={{ padding: "0 16px 14px" }}>
                {subs.map(([sub, cards]) => (
                  <div key={sub} style={{ border: `1px solid ${T.border}`, borderRadius: 10, marginBottom: 8, overflow: "hidden" }}>
                    <button onClick={() => setExpandedSub(expandedSub === sub ? null : sub)} style={{ width: "100%", padding: "9px 12px", display: "flex", justifyContent: "space-between", alignItems: "center", background: T.surface2, border: "none", cursor: "pointer" }}>
                      <span style={{ fontWeight: 600, fontSize: 13, color: T.text }}>{sub}</span>
                      <span style={{ fontSize: 11, color: T.textMuted }}>{cards.length} cards</span>
                    </button>
                    {isSubOpen(sub, subs) && (
                      <div style={{ padding: 10, background: T.surface }}>
                        {cards.map((c, i) => (
                          <div key={i} style={{ padding: "6px 0", borderBottom: `1px solid ${T.border}`, fontSize: 12, color: T.text }}>
                            <strong><MathText>{c.term}</MathText></strong> — <MathText>{c.def}</MathText>
                          </div>
                        ))}
                        <Btn col={col} onClick={() => importSet(folder, sub, cards)} style={{ marginTop: 10, width: "100%", padding: 9 }}>Import to Library</Btn>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        ))}
        {!filteredLibrary.length && <EmptyState T={T} col={col} title="No topics found" hint={`Nothing matches "${query}" — try a different search.`} />}
      </div>
    </div>
  );
}

// ============================================================
// NOTES PAGE
// ============================================================
// Render note text with real headings (bigger + bold; key-takeaways heading underlined) and bullets.
// Renders the plain-text note format, including every block the slash-command menu can
// insert: headings (3 sizes), bullet/numbered/to-do lists, quotes, callouts, dividers,
// code blocks, and simple tables. Multi-line blocks (code, tables) need to look ahead
// across lines, so this walks the lines with an index instead of a plain .map().
// Inline {{name}}...{{/name}} spans, one per style (bold/italic/underline/strike/size/color/
// link) — each is independent, so unlike the old single-style version, several can be active
// on the same run at once (e.g. bold + red). What still isn't supported is nesting a style
// *inside another instance of itself* (bold-inside-bold) — plenty for a plain-text note format.
const NOTE_STYLE_MAP = {
  bold: { fontWeight: 800 },
  italic: { fontStyle: "italic" },
  underline: { textDecoration: "underline" },
  strike: { textDecoration: "line-through" },
  small: { fontSize: "0.82em" },
  large: { fontSize: "1.3em" },
  red: { color: "#ef4444" },
  orange: { color: "#f97316" },
  green: { color: "#16a34a" },
  blue: { color: "#3b82f6" },
  purple: { color: "#a855f7" },
  yellowbg: { background: "#fef9c3", color: "#854d0e" },
  greenbg: { background: "#dcfce7", color: "#166534" },
  bluebg: { background: "#dbeafe", color: "#1e40af" },
  pinkbg: { background: "#fce7f3", color: "#9d174d" },
};
// Toolbar color swatches — a curated subset of NOTE_STYLE_MAP's colors/highlights, in a
// fixed order, for the text-color and highlight pickers.
const NOTE_TEXT_COLORS = ["red", "orange", "green", "blue", "purple"];
const NOTE_HIGHLIGHT_COLORS = ["yellowbg", "greenbg", "bluebg", "pinkbg"];
// A single dot in the toolbar's text-color/highlight popover — a real component (not a plain
// helper called mid-render) since it's the one place the toolbar needs an onClick that only
// touches the editor's ref inside the handler, never during render itself.
function NoteColorSwatch({ name, onPick, onDone, T }) {
  return (
    <button type="button" onMouseDown={e => e.preventDefault()} onClick={() => { onPick(name); onDone(); }} title={name.replace("bg", " highlight")}
      style={{ width: 22, height: 22, borderRadius: "50%", border: `1px solid ${T.border}`, cursor: "pointer", background: NOTE_STYLE_MAP[name].background || NOTE_STYLE_MAP[name].color }} />
  );
}
// Splits plain text around any of `marks` whose `text` appears in it, so a highlighted
// annotation can be rendered as a clickable <mark> wherever that exact phrase shows up —
// simple substring matching rather than character offsets, since NoteText explodes a note
// into many separate block elements (headings, bullets, tables...) rather than one flat text
// node, so there's no single coordinate space to store an offset against.
function splitByMarks(text, marks) {
  if (!marks || !marks.length || !text) return [{ text }];
  let segments = [{ text }];
  marks.forEach(mark => {
    if (!mark.text) return;
    const next = [];
    segments.forEach(seg => {
      if (seg.mark || !seg.text.includes(mark.text)) { next.push(seg); return; }
      const idx = seg.text.indexOf(mark.text);
      if (idx > 0) next.push({ text: seg.text.slice(0, idx) });
      next.push({ text: mark.text, mark });
      if (idx + mark.text.length < seg.text.length) next.push({ text: seg.text.slice(idx + mark.text.length) });
    });
    segments = next;
  });
  return segments;
}
function renderMarkedRun(text, marks, onMarkClick) {
  return splitByMarks(text, marks).map((seg, i) => seg.mark
    ? <mark key={i} onClick={e => { e.stopPropagation(); onMarkClick && onMarkClick(seg.mark, e); }} title={seg.mark.note || "Highlighted — click to add a note"} style={{ background: seg.mark.color + "66", cursor: onMarkClick ? "pointer" : "default", borderRadius: 3, padding: "0 1px" }}>{seg.mark.starred ? "★ " : ""}<MathText>{seg.text}</MathText></mark>
    : <Fragment key={i}><MathText>{seg.text}</MathText></Fragment>
  );
}
function renderInline(text, marks, onMarkClick) {
  if (!text.includes("{{")) return renderMarkedRun(text, marks, onMarkClick);
  const tokens = [];
  // An open tag may carry a value after a colon — only "link" uses it (the URL), e.g.
  // {{link:https://example.com}}...{{/link}} — everything else is a bare {{name}}.
  const re = /\{\{(\/?)(\w+)(?::([^}]*))?\}\}/g;
  let lastIndex = 0, match;
  while ((match = re.exec(text)) !== null) {
    if (match.index > lastIndex) tokens.push({ type: "text", value: text.slice(lastIndex, match.index) });
    tokens.push({ type: match[1] === "/" ? "close" : "open", name: match[2], value: match[3] });
    lastIndex = re.lastIndex;
  }
  if (lastIndex < text.length) tokens.push({ type: "text", value: text.slice(lastIndex) });

  const parts = [];
  const active = {}; // name -> true, or the URL string for "link"
  let key = 0;
  tokens.forEach(tok => {
    if (tok.type === "open" && (NOTE_STYLE_MAP[tok.name] || tok.name === "link")) active[tok.name] = tok.name === "link" ? (tok.value || "") : true;
    else if (tok.type === "close") delete active[tok.name];
    else if (tok.type === "text") {
      const names = Object.keys(active).filter(n => n !== "link");
      const style = names.reduce((s, n) => ({ ...s, ...NOTE_STYLE_MAP[n] }), {});
      const hasBg = names.some(n => NOTE_STYLE_MAP[n]?.background);
      const inner = <span style={{ ...style, padding: hasBg ? "1px 4px" : 0, borderRadius: hasBg ? 4 : 0 }}>{renderMarkedRun(tok.value, marks, onMarkClick)}</span>;
      parts.push(
        active.link !== undefined
          ? <a key={key++} href={active.link} target="_blank" rel="noopener noreferrer" style={{ color: style.color || "#3b82f6", textDecoration: "underline" }}>{inner}</a>
          : <Fragment key={key++}>{inner}</Fragment>
      );
    }
  });
  return parts;
}

// A collapsible toggle block — the one piece of NoteText that needs its own open/closed
// state, since the rest of the renderer is stateless.
function ToggleBlock({ title, color, headingColor, marks, onMarkClick, children }) {
  const [open, setOpen] = useState(false);
  return (
    <div style={{ margin: "4px 0" }}>
      <div onClick={() => setOpen(o => !o)} style={{ display: "flex", alignItems: "center", gap: 6, cursor: "pointer", fontSize: 14, lineHeight: 1.7, color, fontWeight: 600 }}>
        <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke={headingColor} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ transform: open ? "rotate(90deg)" : "none", transition: "transform 0.15s", flexShrink: 0 }}><path d="M3 1l4 4-4 4" /></svg>
        {renderInline(title, marks, onMarkClick)}
      </div>
      {open && <div style={{ marginLeft: 18, marginTop: 2 }}>{children}</div>}
    </div>
  );
}

function NoteText({ text, color, headingColor, marks, onMarkClick }) {
  const lines = String(text || "").split("\n");
  const titleCase = (s) => s.toLowerCase().replace(/\b([a-z])/g, (m, c) => c.toUpperCase());
  const isKey = (s) => /\bkey\s+(takeaway|understanding|point|idea|concept)s?\b/i.test(s);
  const heading = (t, level, key, k) => {
    const size = level === 1 ? 22 : level === 2 ? 18 : 15;
    return <div key={k} style={{ fontSize: size, fontWeight: 800, color: headingColor, margin: level === 1 ? "20px 0 8px" : "16px 0 6px", lineHeight: 1.3, textDecoration: key ? "underline" : "none", textUnderlineOffset: 4 }}>{mathify(t)}</div>;
  };

  const blocks = [];
  let i = 0;
  while (i < lines.length) {
    const raw = lines[i];
    const line = raw.replace(/\s+$/, "");

    // Code block: ```...```
    if (/^```/.test(line.trim())) {
      const codeLines = [];
      i++;
      while (i < lines.length && !/^```/.test(lines[i].trim())) { codeLines.push(lines[i]); i++; }
      if (i < lines.length) i++; // skip the closing fence
      blocks.push(
        <pre key={`code-${i}`} style={{ background: headingColor + "0f", border: `1px solid ${headingColor}22`, borderRadius: 10, padding: "12px 14px", margin: "10px 0", overflowX: "auto", fontSize: 12.5, lineHeight: 1.6, color, fontFamily: "'JetBrains Mono', ui-monospace, monospace", whiteSpace: "pre-wrap" }}>
          {codeLines.join("\n")}
        </pre>
      );
      continue;
    }

    // Image: ![alt](data-url)
    if (/^!\[.*\]\(.+\)\s*$/.test(line)) {
      const m = line.match(/^!\[(.*)\]\((.+)\)\s*$/);
      blocks.push(<img key={i} src={m[2]} alt={m[1] || ""} style={{ maxWidth: "100%", borderRadius: 10, margin: "10px 0", display: "block" }} />);
      i++; continue;
    }

    // Web bookmark: [bookmark](url) — a plain link card, not a fetched rich preview
    // (there's no server here to fetch another site's title/image/favicon from).
    if (/^\[bookmark\]\(.+\)\s*$/.test(line)) {
      const m = line.match(/^\[bookmark\]\((.+)\)\s*$/);
      const url = m[1];
      let domain = url;
      try { domain = new URL(url).hostname.replace(/^www\./, ""); } catch { /* keep raw url as the label */ }
      blocks.push(
        <a key={i} href={url} target="_blank" rel="noopener noreferrer" style={{ display: "flex", alignItems: "center", gap: 10, textDecoration: "none", border: `1px solid ${headingColor}33`, borderRadius: 10, padding: "10px 12px", margin: "8px 0" }}>
          <div style={{ width: 32, height: 32, borderRadius: 8, background: headingColor + "14", color: headingColor, display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
            <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M6.5 9.5l3-3M7 4.5l.7-.7a2.5 2.5 0 0 1 3.5 3.5l-.7.7M9 11.5l-.7.7a2.5 2.5 0 0 1-3.5-3.5l.7-.7" /></svg>
          </div>
          <div style={{ minWidth: 0 }}>
            <div style={{ fontSize: 13, fontWeight: 600, color }}>{domain}</div>
            <div style={{ fontSize: 11, color: headingColor, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{url}</div>
          </div>
        </a>
      );
      i++; continue;
    }

    // Toggle list: ▸ header, followed by 2-space-indented children
    if (/^▸\s+/.test(line)) {
      const t = line.replace(/^▸\s+/, "");
      const startI = i;
      i++;
      const childLines = [];
      while (i < lines.length && /^ {2}/.test(lines[i])) { childLines.push(lines[i].replace(/^ {2}/, "")); i++; }
      blocks.push(
        <ToggleBlock key={`toggle-${startI}`} title={t} color={color} headingColor={headingColor} marks={marks} onMarkClick={onMarkClick}>
          {childLines.map((cl, ci) => <div key={ci} style={{ fontSize: 14, lineHeight: 1.7, color, margin: "2px 0" }}>{renderInline(cl, marks, onMarkClick)}</div>)}
        </ToggleBlock>
      );
      continue;
    }

    // Simple table: consecutive lines that look like | cell | cell |
    if (/^\|.*\|\s*$/.test(line)) {
      const rows = [];
      while (i < lines.length && /^\|.*\|\s*$/.test(lines[i].replace(/\s+$/, ""))) {
        rows.push(lines[i].replace(/\s+$/, "").replace(/^\||\|$/g, "").split("|").map(c => c.trim()));
        i++;
      }
      let header = null, body = rows;
      if (rows.length > 1 && rows[1].every(c => /^:?-{2,}:?$/.test(c))) { header = rows[0]; body = rows.slice(2); }
      blocks.push(
        <div key={`table-${i}`} style={{ overflowX: "auto", margin: "10px 0" }}>
          <table style={{ borderCollapse: "collapse", width: "100%", fontSize: 13 }}>
            {header && <thead><tr>{header.map((c, ci) => <th key={ci} style={{ textAlign: "left", padding: "6px 10px", borderBottom: `2px solid ${headingColor}55`, color: headingColor, fontWeight: 700 }}>{mathify(c)}</th>)}</tr></thead>}
            <tbody>{body.map((r, ri) => <tr key={ri}>{r.map((c, ci) => <td key={ci} style={{ padding: "6px 10px", borderBottom: `1px solid ${headingColor}22`, color }}>{renderInline(c, marks, onMarkClick)}</td>)}</tr>)}</tbody>
          </table>
        </div>
      );
      continue;
    }

    if (line.trim() === "") { blocks.push(<div key={i} style={{ height: 8 }} />); i++; continue; }

    if (/^-{3,}\s*$/.test(line.trim())) { blocks.push(<div key={i} style={{ height: 1, background: headingColor + "33", margin: "16px 0" }} />); i++; continue; }

    if (/^#{1,3}\s+/.test(line)) {
      const level = line.match(/^(#{1,3})/)[1].length;
      const t = line.replace(/^#{1,3}\s+/, "").trim();
      blocks.push(heading(t, level, isKey(t), i)); i++; continue;
    }
    if (/^#{4,6}\s+/.test(line)) { // legacy deep headings collapse to H3
      const t = line.replace(/^#{1,6}\s+/, "").trim();
      blocks.push(heading(t, 3, isKey(t), i)); i++; continue;
    }
    // legacy ALL-CAPS heading -> show as Title Case, bigger + bold
    if (line.length <= 60 && /[A-Z]/.test(line) && line === line.toUpperCase() && /^[A-Z0-9 ,'&()/:.-]+$/.test(line) && !/^•/.test(line)) {
      blocks.push(heading(titleCase(line.trim()), 2, isKey(line), i)); i++; continue;
    }

    if (/^!!!\s+/.test(line)) {
      const t = line.replace(/^!!!\s+/, "");
      blocks.push(
        <div key={i} style={{ display: "flex", gap: 10, alignItems: "flex-start", background: headingColor + "12", borderRadius: 10, padding: "10px 12px", margin: "8px 0" }}>
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke={headingColor} strokeWidth="1.6" style={{ marginTop: 2, flexShrink: 0 }}><circle cx="8" cy="8" r="6.5" /><path d="M8 5.2v3.6M8 10.8h.01" strokeLinecap="round" /></svg>
          <span style={{ fontSize: 14, lineHeight: 1.6, color }}>{renderInline(t, marks, onMarkClick)}</span>
        </div>
      );
      i++; continue;
    }

    if (/^>\s+/.test(line)) {
      const t = line.replace(/^>\s+/, "");
      blocks.push(<div key={i} style={{ borderLeft: `3px solid ${headingColor}`, paddingLeft: 12, margin: "8px 0", fontSize: 14, lineHeight: 1.7, color, fontStyle: "italic", opacity: 0.9 }}>{renderInline(t, marks, onMarkClick)}</div>);
      i++; continue;
    }

    if (/^\[( |x|X)\]\s+/.test(line)) {
      const checked = /^\[(x|X)\]/.test(line);
      const t = line.replace(/^\[( |x|X)\]\s+/, "");
      blocks.push(
        <div key={i} style={{ display: "flex", gap: 8, alignItems: "flex-start", fontSize: 14, lineHeight: 1.7, color, margin: "2px 0" }}>
          <span style={{ width: 16, height: 16, borderRadius: 4, border: `1.6px solid ${headingColor}`, background: checked ? headingColor : "transparent", flexShrink: 0, marginTop: 3, display: "flex", alignItems: "center", justifyContent: "center" }}>
            {checked && <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="#fff" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M1.5 5l2.5 2.5 4.5-5" /></svg>}
          </span>
          <span style={{ textDecoration: checked ? "line-through" : "none", opacity: checked ? 0.6 : 1 }}>{renderInline(t, marks, onMarkClick)}</span>
        </div>
      );
      i++; continue;
    }

    if (/^\d+\.\s+/.test(line)) {
      const num = line.match(/^(\d+)\./)[1];
      const t = line.replace(/^\d+\.\s+/, "");
      blocks.push(<div key={i} style={{ display: "flex", gap: 8, fontSize: 14, lineHeight: 1.7, color, margin: "2px 0" }}><span style={{ color: headingColor, flexShrink: 0, fontWeight: 700, minWidth: 18 }}>{num}.</span><span>{renderInline(t, marks, onMarkClick)}</span></div>);
      i++; continue;
    }

    if (/^[•\-*]\s+/.test(line)) {
      const t = line.replace(/^[•\-*]\s+/, "");
      blocks.push(<div key={i} style={{ display: "flex", gap: 8, fontSize: 14, lineHeight: 1.7, color, margin: "2px 0" }}><span style={{ color: headingColor, flexShrink: 0 }}>•</span><span>{renderInline(t, marks, onMarkClick)}</span></div>);
      i++; continue;
    }

    blocks.push(<div key={i} style={{ fontSize: 14, lineHeight: 1.7, color, margin: "3px 0" }}>{renderInline(line, marks, onMarkClick)}</div>);
    i++;
  }
  return <>{blocks}</>;
}

// Same {{tag}}...{{/tag}} inline formatting NoteText/renderInline render live, but as an HTML
// string instead of JSX — for Print and the plain-text download, which both need real markup/
// text rather than React elements. Reuses NOTE_STYLE_MAP directly (camelCase JS style object ->
// CSS string) so the printed page's colors/weights always match what's actually on screen,
// rather than a second hand-maintained copy of the same five colors drifting out of sync.
function styleObjToCss(obj) {
  return Object.entries(obj).map(([k, v]) => `${k.replace(/[A-Z]/g, c => "-" + c.toLowerCase())}:${v}`).join(";");
}
// String-returning counterpart to MathText/mathify, for building printable HTML — there's no
// React tree there to hand a <Katex> node to, so this renders straight to an HTML string
// (katex.renderToString already returns one). `latexOn` should be whatever the LaTeX toggle
// currently is, so a printed copy matches what the student sees on screen.
function mathToHtml(text, latexOn) {
  const esc = (s) => String(s || "").replace(/[&<>]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
  if (!latexOn) return esc(mathify(stripMathDelims(text)));
  if (!/\$|\\\(|\\\[/.test(text)) return esc(mathify(text));
  let out = "", last = 0, m;
  const re = /\$\$([^$]+?)\$\$|\\\[([\s\S]+?)\\\]|\$([^$\n]+?)\$|\\\(([\s\S]+?)\\\)/g;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) out += esc(mathify(text.slice(last, m.index)));
    const display = m[1] !== undefined || m[2] !== undefined;
    const src = (m[1] ?? m[2] ?? m[3] ?? m[4]).trim();
    out += katexHtml(src, display) || esc(src);
    last = re.lastIndex;
  }
  if (last < text.length) out += esc(mathify(text.slice(last)));
  return out;
}
function noteInlineToHtml(text, latexOn = true) {
  const esc = (s) => String(s || "").replace(/[&<>]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
  if (!text.includes("{{")) return mathToHtml(text, latexOn);
  let out = "", last = 0, m;
  const re = /\{\{(\/?)(\w+)(?::([^}]*))?\}\}/g;
  while ((m = re.exec(text)) !== null) {
    out += mathToHtml(text.slice(last, m.index), latexOn);
    const isClose = m[1] === "/", name = m[2];
    if (name === "link") out += isClose ? "</a>" : `<a href="${esc(m[3] || "")}" style="color:#3b82f6;text-decoration:underline">`;
    else if (NOTE_STYLE_MAP[name]) out += isClose ? "</span>" : `<span style="${styleObjToCss(NOTE_STYLE_MAP[name])}${NOTE_STYLE_MAP[name].background ? ";padding:1px 4px;border-radius:4px" : ""}">`;
    last = re.lastIndex;
  }
  out += mathToHtml(text.slice(last), latexOn);
  return out;
}
// A note's plain-text line format (## headings, • bullets, > quotes, !!! callouts, [ ] checks,
// numbered lists, --- rules) turned into real HTML — the subset of NoteText's block types a
// printed/saved copy actually benefits from; a table or an embedded image is rare enough in a
// note that falling back to a plain paragraph for those is a reasonable trade against the size
// of matching every block type here exactly.
function noteContentToPrintHtml(text, latexOn = true) {
  const noteInlineToHtml_ = (t) => noteInlineToHtml(t, latexOn);
  const lines = String(text || "").split("\n");
  let html = "", listTag = null;
  const closeList = () => { if (listTag) { html += `</${listTag}>`; listTag = null; } };
  for (const raw of lines) {
    const line = raw.replace(/\s+$/, "");
    let m;
    if (line.trim() === "") { closeList(); html += `<div style="height:10px"></div>`; }
    else if (/^-{3,}\s*$/.test(line.trim())) { closeList(); html += "<hr>"; }
    else if ((m = line.match(/^(#{1,6})\s+(.*)$/))) { closeList(); const lvl = Math.min(m[1].length, 3); html += `<h${lvl}>${noteInlineToHtml_(m[2].trim())}</h${lvl}>`; }
    else if ((m = line.match(/^>\s+(.*)$/))) { closeList(); html += `<blockquote>${noteInlineToHtml_(m[1])}</blockquote>`; }
    else if ((m = line.match(/^!!!\s+(.*)$/))) { closeList(); html += `<div class="callout">${noteInlineToHtml_(m[1])}</div>`; }
    else if ((m = line.match(/^\[( |x|X)\]\s+(.*)$/))) { closeList(); const on = /x/i.test(m[1]); html += `<div>${on ? "☑" : "☐"} <span style="${on ? "text-decoration:line-through;opacity:.6" : ""}">${noteInlineToHtml_(m[2])}</span></div>`; }
    else if ((m = line.match(/^\d+\.\s+(.*)$/))) { if (listTag !== "ol") { closeList(); html += "<ol>"; listTag = "ol"; } html += `<li>${noteInlineToHtml_(m[1])}</li>`; }
    else if ((m = line.match(/^[•\-*]\s+(.*)$/))) { if (listTag !== "ul") { closeList(); html += "<ul>"; listTag = "ul"; } html += `<li>${noteInlineToHtml_(m[1])}</li>`; }
    else { closeList(); html += `<p>${noteInlineToHtml_(line)}</p>`; }
  }
  closeList();
  return html;
}

// Once a student has explicitly blocked camera/mic access for this site, no website can make
// the browser's native "Allow?" prompt reappear on its own — every major browser deliberately
// won't re-ask once you've said no, as a security measure against sites nagging you. The best
// the app itself can do is say exactly where to go undo it (varies by browser) and then notice
// the moment it's fixed and retry automatically — see CameraCapture and useDictation's error
// handling, which both use this.
function browserPermissionHelp(kind) {
  const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
  const isSafari = /^((?!chrome|android).)*safari/i.test(ua);
  const isFirefox = /firefox/i.test(ua);
  const label = kind === "camera" ? "Camera" : "Microphone";
  if (isSafari) return `In Safari, go to Safari menu → Settings for This Website (or Settings → Websites → ${label}) and set it to Allow, then come back — no need to reload.`;
  if (isFirefox) return `Click the lock icon in the address bar → Connection secure → More Information → Permissions, and allow the ${label.toLowerCase()} — it'll work here right away.`;
  return `Click the lock (or camera/mic) icon at the left of your address bar, set ${label} to Allow, then come back — no reload needed.`;
}

// On a phone or tablet, handing off to the device's own native camera app (real shutter, flash,
// focus, full resolution) beats anything a getUserMedia preview boxed into this page could do.
// But that hand-off is a no-op on a desktop/laptop — there's no "native camera app" for a
// browser to open, so the file input's capture attribute just falls back to a plain file
// picker with no camera involved at all, which is a straight regression for anyone at a
// computer with a webcam. This tells the two cases apart by input method rather than screen
// width (a resized desktop window is still a desktop) — a coarse, hover-less pointer is what
// actually distinguishes "has a real camera app to hand off to" from "doesn't."
// One control that does both "pick files" and "pick a whole folder" — a native <input> can
// only ever be one or the other (webkitdirectory forces folder-ONLY selection), so the two
// capabilities live on the SAME button via two different gestures instead of two separate
// buttons: a normal tap/click picks files, a press-and-hold (touch) or right-click (mouse/
// trackpad) picks a folder. Returns the event props to spread onto whatever triggers it.
function useFileOrFolderPress(onFiles, onFolder) {
  const timerRef = useRef(null);
  const heldRef = useRef(false);
  const clear = () => { if (timerRef.current) { clearTimeout(timerRef.current); timerRef.current = null; } };
  const start = () => {
    heldRef.current = false;
    clear();
    timerRef.current = setTimeout(() => { heldRef.current = true; onFolder(); }, 550);
  };
  return {
    onPointerDown: start,
    onPointerUp: clear,
    onPointerLeave: clear,
    onPointerCancel: clear,
    onContextMenu: (e) => { e.preventDefault(); onFolder(); },
    // A quick tap/click still fires its own click event right after pointerup — only act on
    // it when the hold didn't already fire the folder picker, or both would run.
    onClick: () => { if (!heldRef.current) onFiles(); },
  };
}

function useCanUseNativeCamera() {
  const [can, setCan] = useState(false);
  useEffect(() => {
    if (typeof window === "undefined") return;
    const mq = window.matchMedia("(pointer: coarse)");
    const apply = () => setCan(mq.matches);
    apply();
    mq.addEventListener("change", apply);
    return () => mq.removeEventListener("change", apply);
  }, []);
  return can;
}

// ── Desktop/laptop fallback camera: requests the device's webcam directly (getUserMedia) since
// there's no native camera app to hand off to there — see useCanUseNativeCamera above for when
// this is actually used instead of the plain capture-attribute file input.
function CameraCapture({ open, col, isDark, T, onCapture, onClose }) {
  const { rendered, closing } = useExitAnimation(open, 200);
  const videoRef = useRef(null);
  const streamRef = useRef(null);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState("");
  const [retryTick, setRetryTick] = useState(0);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    let permStatus = null;
    setReady(false); setError("");

    const attempt = async () => {
      try {
        if (!navigator.mediaDevices?.getUserMedia) throw new Error("unsupported");
        // Without explicit resolution constraints, browsers often default to a fairly low-res
        // stream (sometimes as little as 640×480) even on a camera capable of much better —
        // "ideal" asks for the camera's actual high-resolution capability while still letting
        // it fall back gracefully on a device (or webcam) that can't do this well.
        const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment", width: { ideal: 2560 }, height: { ideal: 1440 } }, audio: false });
        if (cancelled) { stream.getTracks().forEach(t => t.stop()); return; }
        streamRef.current = stream;
        if (videoRef.current) { videoRef.current.srcObject = stream; await videoRef.current.play(); }
        setReady(true); setError("");
      } catch (e) {
        if (cancelled) return;
        setError(
          e && e.name === "NotAllowedError"
            ? `Camera access is blocked. ${browserPermissionHelp("camera")}`
            : "Couldn't access a camera on this device."
        );
      }
    };
    attempt();

    // Where the Permissions API can watch it, notice the moment the student flips it to
    // Allow from wherever their browser puts that control and retry immediately — genuinely
    // no "come back and click something" needed. Not every browser supports querying
    // "camera" this way (Safari notably doesn't), so the manual Try Again button below
    // still covers those.
    if (navigator.permissions?.query) {
      navigator.permissions.query({ name: "camera" }).then(status => {
        if (cancelled) return;
        permStatus = status;
        status.onchange = () => { if (status.state === "granted" && !cancelled) attempt(); };
      }).catch(() => {});
    }

    return () => { cancelled = true; streamRef.current?.getTracks().forEach(t => t.stop()); if (permStatus) permStatus.onchange = null; };
  }, [open, retryTick]);

  if (!rendered) return null;

  const snap = () => {
    const video = videoRef.current;
    if (!video || !video.videoWidth) return;
    const canvas = document.createElement("canvas");
    canvas.width = video.videoWidth; canvas.height = video.videoHeight;
    canvas.getContext("2d").drawImage(video, 0, 0);
    canvas.toBlob(blob => {
      if (!blob) return;
      streamRef.current?.getTracks().forEach(t => t.stop());
      onCapture(new File([blob], `photo-${Date.now()}.jpg`, { type: "image/jpeg" }));
    }, "image/jpeg", 0.92);
  };

  return (
    <div style={{ position: "fixed", inset: 0, zIndex: 400, background: "rgba(0,0,0,0.82)", display: "flex", alignItems: "center", justifyContent: "center", padding: 20, animation: `${closing ? "backdropOut" : "backdropIn"} 0.2s ease both` }}>
      <div style={{ width: "min(1040px, 96vw)", background: T.surface, border: `1px solid ${T.border}`, borderRadius: 20, padding: 18, boxShadow: "var(--sh-lg)", animation: `${closing ? "modalOut" : "modalIn"} 0.22s cubic-bezier(.22,.61,.36,1) both` }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
          <div style={{ fontWeight: 700, fontSize: 14, color: T.text }}>Take a photo</div>
          <button onClick={onClose} style={{ background: "none", border: "none", cursor: "pointer", color: T.textMuted, fontSize: 20, lineHeight: 1, padding: 0 }}>×</button>
        </div>
        {error ? (
          <div style={{ padding: "28px 16px", textAlign: "center", color: T.textMuted, fontSize: 13 }}>{error}</div>
        ) : (
          <div style={{ position: "relative", borderRadius: 14, overflow: "hidden", background: "#000", width: "100%", height: "min(74vh, 760px)" }}>
            {/* "cover" fills the frame edge-to-edge instead of letterboxing — the container's
                fixed aspect ratio rarely matches the camera's own, and "contain" was leaving
                bars of empty black space above and below the actual video. */}
            <video ref={videoRef} playsInline muted style={{ width: "100%", height: "100%", objectFit: "cover", display: ready ? "block" : "none" }} />
            {!ready && <div style={{ padding: 40, textAlign: "center", color: "#fff", fontSize: 13 }}>Requesting camera access…</div>}
          </div>
        )}
        <div style={{ marginTop: 14, display: "flex", justifyContent: "center", gap: 10 }}>
          {error ? (
            <>
              <Btn col={col} variant="secondary" onClick={onClose}>Close</Btn>
              <Btn col={col} onClick={() => setRetryTick(t => t + 1)}>Try Again</Btn>
            </>
          ) : (
            <button onClick={snap} disabled={!ready} title="Capture" style={{ width: 60, height: 60, borderRadius: "50%", background: "#fff", border: `4px solid ${col.primary}`, cursor: ready ? "pointer" : "default", opacity: ready ? 1 : 0.5 }} />
          )}
        </div>
      </div>
    </div>
  );
}

// ============================================================
// SLASH COMMANDS — Notion-style "/" menu for the notes editor
// ============================================================
// Each command either:
//  - `insert`: splices plain-text syntax at the cursor (NoteText below knows how to render it)
//  - `wrap`: inserts a paired {{color}}...{{/color}} marker with the cursor left in between
//  - `action`: needs real logic (image upload, a URL prompt, or acting on the block above)
//
// Not included: Board/Calendar/Gallery/List database views, and Template buttons that
// generate whole pages — those are genuine multi-view database and page-hierarchy features
// that need a real data model (and for databases, structured records) this plain-text,
// single-level notes format doesn't have. Faking them would just be a dead command. Web
// Bookmark is included but as a plain link card — there's no server here to fetch a page's
// real title/image/favicon, so it can't be a true rich preview.
const SLASH_COMMANDS = [
  { id: "text",      section: "Basic blocks",     label: "Text",             desc: "Just start writing plain text",     glyph: "T",   keywords: ["text", "paragraph"],              insert: "" },
  { id: "h1",        section: "Basic blocks",     label: "Heading 1",        desc: "Big section heading",               glyph: "H1",  keywords: ["h1", "heading1", "heading 1"],    insert: "# " },
  { id: "h2",        section: "Basic blocks",     label: "Heading 2",        desc: "Medium section heading",            glyph: "H2",  keywords: ["h2", "heading2", "heading 2"],    insert: "## " },
  { id: "h3",        section: "Basic blocks",     label: "Heading 3",        desc: "Small section heading",             glyph: "H3",  keywords: ["h3", "heading3", "heading 3"],    insert: "### " },
  { id: "todo",      section: "Basic blocks",     label: "To-do list",       desc: "Checkbox you can tick off",         glyph: "☐",  keywords: ["todo", "checkbox", "check"],      insert: "[ ] " },
  { id: "bullet",    section: "Basic blocks",     label: "Bulleted list",    desc: "Simple bullet point",               glyph: "•",   keywords: ["bullet", "bulleted", "list", "ul"], insert: "• " },
  { id: "numbered",  section: "Basic blocks",     label: "Numbered list",    desc: "List with numbers",                 glyph: "1.",  keywords: ["numbered", "number", "ol"],       insert: "1. " },
  { id: "toggle",    section: "Basic blocks",     label: "Toggle list",      desc: "Collapsible drop-down list",        glyph: "▸",   keywords: ["toggle", "collapse", "dropdown"], insert: "▸ Toggle\n  ", cursorOffset: 8 },
  { id: "image",     section: "Media & advanced", label: "Image",           desc: "Upload an image into this note",     glyph: "IMG", keywords: ["image", "picture", "photo", "upload"], action: "image" },
  { id: "web",       section: "Media & advanced", label: "Web bookmark",    desc: "Add a link as a plain bookmark card", glyph: "WEB", keywords: ["web", "bookmark", "link", "url"], action: "web" },
  { id: "code",      section: "Media & advanced", label: "Code",            desc: "Monospace code block",               glyph: "</>", keywords: ["code"],                            insert: "```\n\n```", cursorOffset: 4 },
  { id: "divider",   section: "Media & advanced", label: "Divider",         desc: "Clean horizontal line",              glyph: "―",   keywords: ["divider", "hr", "line"],           insert: "---\n" },
  { id: "callout",   section: "Media & advanced", label: "Callout",         desc: "Highlighted box with an icon",       glyph: "!",   keywords: ["callout", "note", "highlight"],    insert: "!!! " },
  { id: "quote",     section: "Media & advanced", label: "Quote",           desc: "Indented quote block",               glyph: "❝",  keywords: ["quote"],                           insert: "> " },
  { id: "table",     section: "Media & advanced", label: "Table",           desc: "Simple 2x2 table",                   glyph: "▦",   keywords: ["table"],                           insert: "| Header | Header |\n| --- | --- |\n| Cell | Cell |\n" },
  { id: "red",       section: "Color",            label: "Red text",        desc: "Colors the text you type next",      glyph: "A",   glyphColor: "#ef4444", keywords: ["red"],       wrap: "red" },
  { id: "blue",      section: "Color",            label: "Blue text",       desc: "Colors the text you type next",      glyph: "A",   glyphColor: "#3b82f6", keywords: ["blue"],      wrap: "blue" },
  { id: "green",     section: "Color",            label: "Green text",      desc: "Colors the text you type next",      glyph: "A",   glyphColor: "#16a34a", keywords: ["green"],     wrap: "green" },
  { id: "yellowbg",  section: "Color",            label: "Yellow background", desc: "Highlights the text you type next", glyph: "A", glyphColor: "#ca8a04", keywords: ["yellow", "highlight", "background"], wrap: "yellowbg" },
  { id: "duplicate", section: "Block actions",    label: "Duplicate",       desc: "Copies the block above this one",    glyph: "⧉",   keywords: ["duplicate", "copy"], action: "duplicate" },
  { id: "delete",    section: "Block actions",    label: "Delete",          desc: "Removes the block above this one",   glyph: "✕",   keywords: ["delete", "remove"],  action: "delete" },
];

function SlashCommandGlyph({ glyph, glyphColor, col, isDark }) {
  return (
    <div style={{ width: 26, height: 26, borderRadius: 7, flexShrink: 0, display: "flex", alignItems: "center", justifyContent: "center", background: isDark ? col.primary + "22" : col.light, color: glyphColor || col.primary, fontSize: 11, fontWeight: 800 }}>
      {glyph}
    </div>
  );
}

// Where to put the slash menu, vertically, inside a <textarea> — textareas don't expose
// the caret's real pixel position, and the DOM-mirroring trick to approximate it has a lot
// of ways to quietly go wrong (font/box-model copying edge cases). This trades exact
// horizontal placement (it just hugs the left edge of the textarea) for something that
// reliably works: count newlines up to the cursor and multiply by the known line height.
function getCaretLineCoords(textarea, position) {
  const style = window.getComputedStyle(textarea);
  const lineHeight = parseFloat(style.lineHeight) || Math.round(parseFloat(style.fontSize) * 1.3);
  const linesBefore = textarea.value.slice(0, position).split("\n").length; // 1-based
  return {
    top: linesBefore * lineHeight - textarea.scrollTop,
    left: parseFloat(style.paddingLeft) || 0,
    height: lineHeight,
  };
}

function SlashMenu({ items, selected, x, y, col, isDark, T, onPick }) {
  if (!items.length) return null;
  return (
    <div data-slash-menu style={{
      position: "fixed", top: y, left: x, zIndex: 120, width: 260, maxHeight: 340, overflowY: "auto",
      background: T.surface, border: `1px solid ${T.border}`, borderRadius: 12, boxShadow: "var(--sh-lg)", padding: 6,
      animation: "dropIn 0.12s ease both",
    }}>
      {items.map((cmd, i) => {
        const showHeader = i === 0 || items[i - 1].section !== cmd.section;
        return (
          <div key={cmd.id}>
            {showHeader && (
              <div style={{ fontSize: 10, fontWeight: 700, color: T.textMuted, textTransform: "uppercase", letterSpacing: "0.06em", padding: "8px 8px 4px" }}>{cmd.section}</div>
            )}
            <div
              onMouseDown={e => { e.preventDefault(); onPick(cmd); }}
              style={{
                display: "flex", alignItems: "center", gap: 10, padding: "7px 8px", borderRadius: 8, cursor: "pointer",
                background: i === selected ? (isDark ? col.primary + "22" : col.light) : "transparent",
              }}
            >
              <SlashCommandGlyph glyph={cmd.glyph} glyphColor={cmd.glyphColor} col={col} isDark={isDark} />
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: 13, fontWeight: 600, color: T.text }}>{cmd.label}</div>
                <div style={{ fontSize: 11, color: T.textMuted, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{cmd.desc}</div>
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}

function NotesPage({ notes, setNotes, setSets, setActiveSet, setStudyMode, setStudyReturnTo, sendToTutor, openNoteInTutor, col, isDark, T, navigate, addXP, addNotification, soundOn, goToSets, folders, createFolder, renameFolder, deleteFolder, folderColors, setFolderColor, earnBadge, openFolderRequest, clearOpenFolderRequest, setBinFiles, requestConfirm, trackEvent }) {
  const minimal = useContext(MinimalModeContext);
  const mobile = useContext(MobileModeContext);
  const latexMode = useContext(LatexModeContext);
  const notesFileInputRef = useRef(null);
  const notesFolderInputRef = useRef(null);
  // The "Choose files" button's own click picks files; press-and-hold (or right-click) picks
  // a whole folder instead — see useFileOrFolderPress.
  const fileOrFolderPress = useFileOrFolderPress(
    () => notesFileInputRef.current?.click(),
    () => notesFolderInputRef.current?.click(),
  );
  const [sel, setSel] = useState(null); // { text, x, y } current highlight in read view
  const onSelect = () => {
    const s = window.getSelection && window.getSelection();
    const text = s ? String(s).toString().trim() : "";
    if (!text || text.length < 2) { setSel(null); return; }
    try {
      const r = s.getRangeAt(0).getBoundingClientRect();
      setSel({ text, x: r.left + r.width / 2, y: r.top });
    } catch { setSel(null); }
  };
  const [activeNote, setActiveNote] = useState(null);
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState(""); const [content, setContent] = useState("");
  // Highlight-and-comment annotations, separate from editing the note's actual text — read
  // mode only. Kept on the note object itself (`marks: [{ id, text, color, note, starred }]`)
  // so they persist the same way the rest of a note already does.
  const [openMarkId, setOpenMarkId] = useState(null);
  const [markPopoverPos, setMarkPopoverPos] = useState(null);
  const updateNoteMarks = (updater) => {
    if (!activeNote || !activeNote.id) return;
    setNotes(prev => prev.map(n => n.id === activeNote.id ? { ...n, marks: updater(n.marks || []) } : n));
    setActiveNote(prev => (prev ? { ...prev, marks: updater(prev.marks || []) } : prev));
  };
  const addHighlight = (text, x, y) => {
    if (!activeNote || !activeNote.id) return;
    const mark = { id: "m" + Date.now(), text, color: MARK_COLORS[(activeNote.marks || []).length % MARK_COLORS.length], note: "", starred: false };
    updateNoteMarks(prev => [...prev, mark]);
    setMarkPopoverPos({ x, y });
    setOpenMarkId(mark.id);
  };
  const [working, setWorking] = useState(null);   // note id currently being converted
  const [ready, setReady] = useState(null);        // { noteId, set } once cards exist
  const [transcribing, setTranscribing] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const cameraInputRef = useRef(null);
  const canUseNativeCamera = useCanUseNativeCamera();
  const [showCamera, setShowCamera] = useState(false);
  // Files picked (dropped, chosen, or photographed) but not yet transcribed — nothing gets
  // read/turned into a note until the student actually confirms it here.
  const [pendingFiles, setPendingFiles] = useState(null);
  // ---- Writing Mode: a dedicated essay/book-writing assistant for the editor ----------------
  // Sticky across notes (it's a mode you turn on, like dark mode), but the sidebar chat itself
  // is per-note — reset in openNote/newNote/closeNote below.
  const [writingMode, setWritingMode] = useState(false);
  const [writerMessages, setWriterMessages] = useState([]); // [{ role: "user"|"assistant", text, streaming? }]
  const [writerInput, setWriterInput] = useState("");
  const [writerBusy, setWriterBusy] = useState(false);
  const [enhancing, setEnhancing] = useState(false);
  // The editor's current real (non-collapsed) selection, so the AI Writer knows what you're
  // pointing at and can act on it directly from a plain chat message instead of dedicated buttons.
  const [selection, setSelection] = useState(null); // { text, start, end } | null
  // ChatGPT-style: don't flash the thinking dots for a fast reply — only once it's actually
  // taken a beat (1s), same pattern as the Tutor's own `showThinking`.
  const [writerThinking, setWriterThinking] = useState(false);
  useEffect(() => {
    if (!writerBusy) { setWriterThinking(false); return; }
    const t = setTimeout(() => setWriterThinking(true), 1000);
    return () => clearTimeout(t);
  }, [writerBusy]);
  // The note whose share menu (subject + public/private) is open — openable from the note
  // list, the read view, or the editor. {} means an unsaved draft (menu says "save first").
  const [shareTarget, setShareTarget] = useState(null);
  const shareMenu = useExitAnimation(!!shareTarget, 200);
  const [renamingNoteId, setRenamingNoteId] = useState(null);
  const [renameDraft, setRenameDraft] = useState("");
  const startRenameNote = (n) => { setRenamingNoteId(n.id); setRenameDraft(n.title); };
  // Folders — same shared list as the Library's, so a folder can hold both sets and notes.
  const [expandedFolder, setExpandedFolder] = useState(null);
  // A note generated elsewhere (currently: the Resource Bin's "Notes" action) can ask to land
  // here with its folder already expanded, instead of the flat list — same pattern as Library's
  // openFolderRequest, consumed once then cleared.
  useEffect(() => {
    if (!openFolderRequest) return;
    setExpandedFolder(openFolderRequest);
    clearOpenFolderRequest && clearOpenFolderRequest();
  }, [openFolderRequest, clearOpenFolderRequest]);
  const [renamingFolder, setRenamingFolder] = useState(null);
  const [folderRenameDraft, setFolderRenameDraft] = useState("");
  const startRenameFolder = (f) => { setRenamingFolder(f); setFolderRenameDraft(f); };
  const commitRenameFolder = (f) => { renameFolder(f, folderRenameDraft); setRenamingFolder(null); };
  const [addingFolder, setAddingFolder] = useState(false);
  const [newFolderName, setNewFolderName] = useState("");
  const commitNewFolder = () => { createFolder(newFolderName); setNewFolderName(""); setAddingFolder(false); };
  const [colorPickerFolder, setColorPickerFolder] = useState(null);
  const moveNoteToFolder = (id, folderName) => {
    const target = notes.find(n => n.id === id);
    if (!target || (target.folder || "") === folderName) return;
    setNotes(prev => prev.map(n => n.id === id ? { ...n, folder: folderName } : n));
    addNotification(folderName ? `Moved "${target.title}" to "${folderName}"` : `Removed "${target.title}" from its folder`);
    earnBadge && earnBadge("b46"); // Organizer
  };
  // Multi-select — see useMultiSelect above. A "Select" button arms a circular checkmark on
  // every note; tapping one (or dragging a box over several) toggles them, and a bulk-action
  // bar appears once at least one is checked.
  const { selectMode, setSelectMode, selectedIds: selectedNoteIds, setSelectedIds: setSelectedNoteIds, toggleSelected: toggleNoteSelected, clearSelection: clearNoteSelection, exitSelectMode: exitNoteSelectMode, marqueeBox, startMarquee } = useMultiSelect("data-note-id");
  const bulkMoveNotesToFolder = (folderName) => {
    setNotes(prev => prev.map(n => selectedNoteIds.has(n.id) ? { ...n, folder: folderName } : n));
    addNotification(folderName ? `Moved ${selectedNoteIds.size} note${selectedNoteIds.size === 1 ? "" : "s"} to "${folderName}"` : `Removed ${selectedNoteIds.size} note${selectedNoteIds.size === 1 ? "" : "s"} from their folder`);
    earnBadge && earnBadge("b46"); // Organizer
    clearNoteSelection();
  };
  const bulkDeleteNotes = () => {
    const count = selectedNoteIds.size;
    requestConfirm({
      title: `Delete ${count} note${count === 1 ? "" : "s"}?`,
      message: "This can't be undone.",
      confirmLabel: "Delete",
      kind: "delete-note",
      onConfirm: () => {
        setNotes(prev => prev.filter(n => !selectedNoteIds.has(n.id)));
        addNotification(`Deleted ${count} note${count === 1 ? "" : "s"}`);
        clearNoteSelection();
      },
    });
  };
  const [bulkMoveOpen, setBulkMoveOpen] = useState(false);
  const [bulkMovePos, setBulkMovePos] = useState({ top: 0, left: 0 });
  // Dragging a note that's part of the current selection moves the WHOLE selection, not just
  // the one grabbed — same as dragging one selected icon among several in Finder/Explorer.
  const handleNoteDrop = (id, folderName) => {
    if (selectMode && selectedNoteIds.has(id) && selectedNoteIds.size > 1) bulkMoveNotesToFolder(folderName);
    else moveNoteToFolder(id, folderName);
  };
  const { draggedId: draggedNoteId, dragOverFolder, ghostPos: noteGhostPos, draggedLabel: noteDraggedLabel, start: startNoteDrag, guardClick: guardNoteClick } = useFolderDrag(handleNoteDrop);
  useEffect(() => {
    const h = (e) => { if (!e.target.closest("[data-menu-root]")) setBulkMoveOpen(false); };
    document.addEventListener("mousedown", h);
    return () => document.removeEventListener("mousedown", h);
  }, []);
  const commitRenameNote = (id) => {
    setNotes(prev => prev.map(n => n.id === id ? { ...n, title: renameDraft.trim() || n.title } : n));
    setRenamingNoteId(null);
  };

  // Slash-command menu (Notion-style "/") in the note editor.
  const contentRef = useRef(null);
  const imageInputRef = useRef(null);
  const pendingImageSpot = useRef(null); // { triggerStart, pos } while the file picker is open
  const [slash, setSlash] = useState(null); // { query, triggerStart, x, y, selected }
  // Which formatting-toolbar swatch popover ("text" or "highlight" color) is open, if any.
  const [colorMenuOpen, setColorMenuOpen] = useState(null);
  // The editor is a plain textarea, so while editing you see the raw {{color}}/{{large}} tokens,
  // not the styling — which makes color/size look like they "did nothing." A live preview renders
  // the formatted result as you type so the formatting is actually visible. On by default.
  const slashItems = slash
    ? SLASH_COMMANDS.filter(c => {
        const q = slash.query.toLowerCase();
        return c.label.toLowerCase().includes(q) || (c.keywords || []).some(k => k.includes(q));
      })
    : [];

  // Auto-grow the editor textarea to fit its content, so the whole page scrolls instead of a
  // trapped inner scrollbar. Without this the textarea is a fixed 60vh box whose bottom sits
  // under the mobile keyboard — you literally can't scroll to the end of a long note.
  useEffect(() => {
    const el = contentRef.current;
    if (!el) return;
    // Resetting to "auto" to re-measure scrollHeight forces the page's scrolling container to
    // momentarily shrink (this textarea IS most of the page's height) — if you were scrolled
    // down, the browser clamps that container's scroll position to fit before the height is set
    // back. The container has CSS scroll-behavior: smooth, so restoring it with a plain
    // `scrollTop =` assignment animated the jump back into place instead of applying it
    // instantly — every keystroke snapped to the top and then visibly glided back down, which
    // is the actual "glitch." `behavior: "instant"` bypasses that and lands it immediately.
    const scroller = el.closest("main") || document.scrollingElement;
    const prevScrollTop = scroller ? scroller.scrollTop : 0;
    el.style.height = "auto";
    el.style.height = el.scrollHeight + "px";
    if (scroller) scroller.scrollTo({ top: prevScrollTop, behavior: "instant" });
  }, [content, editing, activeNote]);

  const onContentChange = (e) => {
    const val = e.target.value;
    setContent(val);
    const el = e.target;
    const pos = el.selectionStart;
    // Find the start of the current "word" the caret is in; open the menu only if it
    // starts with "/" right after the start of a line or a space (not mid-word).
    let start = pos;
    while (start > 0 && !/[\n ]/.test(val[start - 1])) start--;
    const token = val.slice(start, pos);
    if (token.startsWith("/")) {
      const coords = getCaretLineCoords(el, pos);
      const rect = el.getBoundingClientRect();
      const x = Math.min(rect.left + coords.left, window.innerWidth - 276);
      const y = Math.min(rect.top + coords.top + 6, window.innerHeight - 330);
      setSlash({ query: token.slice(1), triggerStart: start, x, y, selected: 0 });
    } else if (slash) {
      setSlash(null);
    }
  };

  // Splices text in at the trigger position and places the cursor `caretOffset` after it.
  const spliceAtTrigger = (triggerStart, pos, textToInsert, caretOffset) => {
    const before = content.slice(0, triggerStart);
    const after = content.slice(pos);
    setContent(before + textToInsert + after);
    const caretAt = before.length + (caretOffset ?? textToInsert.length);
    const el = contentRef.current;
    requestAnimationFrame(() => { if (el) { el.focus(); el.setSelectionRange(caretAt, caretAt); } });
  };

  // "Block actions" (duplicate/delete) act on the nearest non-empty line above the one
  // you typed "/" on, since typing "/" always starts on an otherwise-empty line.
  const runBlockAction = (action, triggerStart, pos) => {
    const cleared = content.slice(0, triggerStart) + content.slice(pos);
    const lines = cleared.split("\n");
    const curLineIdx = cleared.slice(0, triggerStart).split("\n").length - 1;
    let targetIdx = curLineIdx - 1;
    while (targetIdx >= 0 && lines[targetIdx].trim() === "") targetIdx--;
    if (targetIdx >= 0) {
      if (action === "duplicate") lines.splice(targetIdx + 1, 0, lines[targetIdx]);
      else if (action === "delete") lines.splice(targetIdx, 1);
    } else if (action === "delete" || action === "duplicate") {
      addNotification("No block above to " + action + ".");
    }
    setContent(lines.join("\n"));
    const el = contentRef.current;
    requestAnimationFrame(() => el?.focus());
  };

  const pickSlashCommand = (cmd) => {
    if (!slash) return;
    const el = contentRef.current;
    const pos = el ? el.selectionStart : slash.triggerStart + 1 + slash.query.length;
    const { triggerStart } = slash;
    setSlash(null);

    if (cmd.action === "image") {
      pendingImageSpot.current = { triggerStart, pos };
      imageInputRef.current?.click();
      return;
    }
    if (cmd.action === "web") {
      const url = (typeof window !== "undefined" ? window.prompt("Paste a URL to bookmark:") : "") || "";
      spliceAtTrigger(triggerStart, pos, url.trim() ? `[bookmark](${url.trim()})\n` : "");
      return;
    }
    if (cmd.action === "duplicate" || cmd.action === "delete") {
      runBlockAction(cmd.action, triggerStart, pos);
      return;
    }
    if (cmd.wrap) {
      const open = `{{${cmd.wrap}}}`, close = `{{/${cmd.wrap}}}`;
      spliceAtTrigger(triggerStart, pos, open + close, open.length);
      return;
    }
    spliceAtTrigger(triggerStart, pos, cmd.insert, cmd.cursorOffset);
  };

  const onImagePicked = (file) => {
    const spot = pendingImageSpot.current;
    pendingImageSpot.current = null;
    if (!file || !spot) return;
    const reader = new FileReader();
    reader.onload = () => {
      const before = content.slice(0, spot.triggerStart);
      const after = content.slice(spot.pos);
      setContent(before + `![](${reader.result})\n` + after);
    };
    reader.readAsDataURL(file);
  };

  // ---- Formatting toolbar (Bold/Italic/etc.) -------------------------------------------
  // Wraps the current selection in a {{name}}...{{/name}} inline style token — the same
  // token NoteText's renderInline already understands. With nothing selected, it inserts an
  // empty pair and parks the caret between them so typing continues in that style, matching
  // how a real toolbar's Bold button behaves.
  const wrapInlineStyle = (name, value) => {
    const el = contentRef.current;
    if (!el) return;
    const start = el.selectionStart, end = el.selectionEnd;
    const open = value !== undefined ? `{{${name}:${value}}}` : `{{${name}}}`;
    const close = `{{/${name}}}`;
    const selected = content.slice(start, end);
    setContent(content.slice(0, start) + open + selected + close + content.slice(end));
    const caretAt = start === end ? start + open.length : start + open.length + selected.length + close.length;
    requestAnimationFrame(() => { el.focus(); el.setSelectionRange(caretAt, caretAt); });
  };
  // Font size, text color, and highlight are each exclusive within their own category (you
  // can be small XOR large, red XOR blue, ...), unlike bold/italic/etc. which can freely
  // stack — so this strips any existing wrap from that category before applying the new
  // one, instead of nesting another one on top. Requires an actual selection (there's no
  // sensible "click to type in blue" mode for a dropdown/swatch the way there is for Bold).
  const wrapExclusive = (categoryNames, chosen) => {
    const el = contentRef.current;
    if (!el) return;
    const start = el.selectionStart, end = el.selectionEnd;
    // Size/color/highlight apply to a selection — silently doing nothing reads as "it's broken,"
    // so tell the student what to do instead.
    if (start === end) { addNotification("Select the text you want to change first, then pick a size or color."); return; }
    const pattern = new RegExp(`\\{\\{\\/?(?:${categoryNames.join("|")})\\}\\}`, "g");
    const stripped = content.slice(start, end).replace(pattern, "");
    const withChosen = chosen ? `{{${chosen}}}${stripped}{{/${chosen}}}` : stripped;
    setContent(content.slice(0, start) + withChosen + content.slice(end));
    const caretAt = start + withChosen.length;
    requestAnimationFrame(() => { el.focus(); el.setSelectionRange(caretAt, caretAt); });
  };
  const setFontSize = (size) => wrapExclusive(["small", "large"], size);
  const setTextColor = (c) => wrapExclusive(NOTE_TEXT_COLORS, c);
  const setHighlight = (c) => wrapExclusive(NOTE_HIGHLIGHT_COLORS, c);
  const insertLink = () => {
    const url = (typeof window !== "undefined" ? window.prompt("Link URL:") : "") || "";
    if (!url.trim()) return;
    wrapInlineStyle("link", url.trim());
  };
  // Strips every inline style/link token from the selection, leaving the plain text.
  const clearInlineFormatting = () => {
    const el = contentRef.current;
    if (!el) return;
    const start = el.selectionStart, end = el.selectionEnd;
    if (start === end) return;
    const selected = content.slice(start, end).replace(/\{\{\/?\w+(?::[^}]*)?\}\}/g, "");
    setContent(content.slice(0, start) + selected + content.slice(end));
    const caretAt = start + selected.length;
    requestAnimationFrame(() => { el.focus(); el.setSelectionRange(caretAt, caretAt); });
  };

  // Every block-level prefix the toolbar (or the slash menu) can put on a line — used to
  // strip whichever one is already there before applying a different one, so clicking
  // "Heading 1" on a bulleted line switches it to a heading instead of prepending "# " to "• ".
  const ALL_BLOCK_PREFIXES = [/^#{1,6}\s+/, /^[•\-*]\s+/, /^\d+\.\s+/, /^\[( |x|X)\]\s+/, /^>\s+/];
  // Applies `prefixFor` to every line the selection touches, unless every one of those lines
  // already matches `matchPattern` — in which case it strips instead, so clicking the same
  // toolbar button twice toggles the format off (a real toggle, unlike the slash menu's
  // one-shot insert).
  const toggleBlockFormat = (matchPattern, prefixFor) => {
    const el = contentRef.current;
    if (!el) return;
    const start = el.selectionStart, end = el.selectionEnd;
    const lineStart = content.lastIndexOf("\n", start - 1) + 1;
    const lineEndIdx = content.indexOf("\n", end);
    const lineEnd = lineEndIdx === -1 ? content.length : lineEndIdx;
    const lines = content.slice(lineStart, lineEnd).split("\n");
    const alreadyOn = lines.every(l => !l.trim() || matchPattern.test(l));
    let n = 0;
    const next = lines.map(l => {
      if (!l.trim()) return l;
      const bare = ALL_BLOCK_PREFIXES.reduce((s, p) => s.replace(p, ""), l);
      if (alreadyOn) return bare;
      n++;
      return prefixFor(bare, n);
    }).join("\n");
    setContent(content.slice(0, lineStart) + next + content.slice(lineEnd));
    requestAnimationFrame(() => el.focus());
  };
  const setHeading = (level) => {
    if (!level) { toggleBlockFormat(/(?!)/, (s) => s); return; } // "Paragraph" — always strip, never toggle back on
    toggleBlockFormat(new RegExp(`^#{${level}}\\s+`), (s) => "#".repeat(level) + " " + s);
  };
  const toggleBullet = () => toggleBlockFormat(/^[•\-*]\s+/, (s) => "• " + s);
  const toggleNumbered = () => toggleBlockFormat(/^\d+\.\s+/, (s, n) => `${n}. ` + s);
  const toggleChecklist = () => toggleBlockFormat(/^\[( |x|X)\]\s+/, (s) => "[ ] " + s);
  const toggleQuote = () => toggleBlockFormat(/^>\s+/, (s) => "> " + s);

  const onContentKeyDown = (e) => {
    // Same shortcuts as any real editor's toolbar — Cmd on Mac, Ctrl elsewhere.
    if (e.metaKey || e.ctrlKey) {
      if (e.key === "b") { e.preventDefault(); wrapInlineStyle("bold"); return; }
      if (e.key === "i") { e.preventDefault(); wrapInlineStyle("italic"); return; }
      if (e.key === "u") { e.preventDefault(); wrapInlineStyle("underline"); return; }
    }
    if (!slash) return;
    if (e.key === "Escape") { e.preventDefault(); setSlash(null); return; }
    if (e.key === "ArrowDown") { e.preventDefault(); setSlash(s => ({ ...s, selected: Math.min(s.selected + 1, Math.max(0, slashItems.length - 1)) })); return; }
    if (e.key === "ArrowUp") { e.preventDefault(); setSlash(s => ({ ...s, selected: Math.max(s.selected - 1, 0) })); return; }
    if ((e.key === "Enter" || e.key === "Tab") && slashItems.length) { e.preventDefault(); pickSlashCommand(slashItems[slash.selected]); return; }
  };

  // The always-visible formatting toolbar shown above the editor — unlike the "/" menu
  // (fast, but has to be discovered), every one of these is a plain visible button so
  // formatting a note doesn't require knowing the slash commands exist.
  const toolbarBtn = { width: 30, height: 30, borderRadius: 7, border: "none", cursor: "pointer", background: isDark ? col.primary + "1a" : T.surface2, color: T.text, fontSize: 13, fontWeight: 700, display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 };
  const toolbarSelect = { height: 30, borderRadius: 7, border: "none", background: isDark ? col.primary + "1a" : T.surface2, color: T.text, fontSize: 12, fontWeight: 600, padding: "0 6px", cursor: "pointer" };
  const toolbarDivider = <div style={{ width: 1, height: 20, background: T.border, margin: "0 2px" }} />;
  const writerQuickBtn = { padding: "5px 9px", borderRadius: 8, border: `1px solid ${T.border}`, background: "none", color: T.text, fontSize: 11, fontWeight: 600, cursor: "pointer" };
  const writingBtn = { padding: "6px 12px", borderRadius: 8, border: "none", cursor: "pointer", fontSize: 12, fontWeight: 700, whiteSpace: "nowrap" };
  const thinkingDots = (size = 5) => [0, 1, 2].map(d => <span key={d} style={{ width: size, height: size, borderRadius: "50%", background: col.primary, display: "inline-block", animation: `bounceDot 1.2s ${d * 0.16}s infinite ease-in-out` }} />);
  const toolbar = (
    <div style={{ display: "flex", flexWrap: "wrap", gap: 6, alignItems: "center", paddingBottom: 10, marginBottom: 10, borderBottom: `1px solid ${T.border}` }}>
      <select value="ph" onChange={e => setHeading(Number(e.target.value))} style={toolbarSelect} title="Paragraph style">
        <option value="ph" disabled>Style</option>
        <option value="0">Paragraph</option>
        <option value="1">Heading 1</option>
        <option value="2">Heading 2</option>
        <option value="3">Heading 3</option>
      </select>
      {toolbarDivider}
      <button type="button" onClick={() => wrapInlineStyle("bold")} title="Bold (Ctrl/Cmd+B)" style={toolbarBtn}><b>B</b></button>
      <button type="button" onClick={() => wrapInlineStyle("italic")} title="Italic (Ctrl/Cmd+I)" style={toolbarBtn}><i>I</i></button>
      <button type="button" onClick={() => wrapInlineStyle("underline")} title="Underline (Ctrl/Cmd+U)" style={toolbarBtn}><u>U</u></button>
      <button type="button" onClick={() => wrapInlineStyle("strike")} title="Strikethrough" style={toolbarBtn}><s>S</s></button>
      {toolbarDivider}
      <select value="ph" onChange={e => setFontSize(e.target.value === "normal" ? "" : e.target.value)} style={toolbarSelect} title="Font size">
        <option value="ph" disabled>Size</option>
        <option value="small">Small</option>
        <option value="normal">Normal</option>
        <option value="large">Large</option>
      </select>
      <div style={{ position: "relative" }} data-color-menu>
        <button type="button" onClick={() => setColorMenuOpen(o => o === "text" ? null : "text")} title="Text color" style={toolbarBtn}><span style={{ borderBottom: "2.5px solid #ef4444" }}>A</span></button>
        {colorMenuOpen === "text" && (
          <div data-color-menu style={{ position: "absolute", top: 36, left: 0, zIndex: 60, display: "flex", gap: 6, alignItems: "center", background: T.surface, border: `1px solid ${T.border}`, borderRadius: 10, padding: 8, boxShadow: "var(--sh-md)" }}>
            {NOTE_TEXT_COLORS.map(name => <NoteColorSwatch key={name} name={name} onPick={setTextColor} onDone={() => setColorMenuOpen(null)} T={T} />)}
            <button type="button" onMouseDown={e => e.preventDefault()} onClick={() => { setTextColor(null); setColorMenuOpen(null); }} title="Clear color" style={{ fontSize: 10, color: T.textMuted, background: "none", border: `1px solid ${T.border}`, borderRadius: "50%", width: 22, height: 22, cursor: "pointer" }}>✕</button>
          </div>
        )}
      </div>
      <div style={{ position: "relative" }} data-color-menu>
        <button type="button" onClick={() => setColorMenuOpen(o => o === "highlight" ? null : "highlight")} title="Highlight" style={toolbarBtn}>
          <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M9.5 2.5l4 4-6.5 6.5H3v-4z" /><path d="M2 14.5h12" /></svg>
        </button>
        {colorMenuOpen === "highlight" && (
          <div data-color-menu style={{ position: "absolute", top: 36, left: 0, zIndex: 60, display: "flex", gap: 6, alignItems: "center", background: T.surface, border: `1px solid ${T.border}`, borderRadius: 10, padding: 8, boxShadow: "var(--sh-md)" }}>
            {NOTE_HIGHLIGHT_COLORS.map(name => <NoteColorSwatch key={name} name={name} onPick={setHighlight} onDone={() => setColorMenuOpen(null)} T={T} />)}
            <button type="button" onMouseDown={e => e.preventDefault()} onClick={() => { setHighlight(null); setColorMenuOpen(null); }} title="Clear highlight" style={{ fontSize: 10, color: T.textMuted, background: "none", border: `1px solid ${T.border}`, borderRadius: "50%", width: 22, height: 22, cursor: "pointer" }}>✕</button>
          </div>
        )}
      </div>
      {toolbarDivider}
      <button type="button" onClick={toggleBullet} title="Bulleted list" style={toolbarBtn}>•≡</button>
      <button type="button" onClick={toggleNumbered} title="Numbered list" style={toolbarBtn}>1.≡</button>
      <button type="button" onClick={toggleChecklist} title="Checklist" style={toolbarBtn}>☑</button>
      <button type="button" onClick={toggleQuote} title="Quote" style={toolbarBtn}>❝</button>
      {toolbarDivider}
      <button type="button" onClick={insertLink} title="Insert link" style={toolbarBtn}>
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d="M6.5 9.5l3-3M7 4.5l.7-.7a2.5 2.5 0 0 1 3.5 3.5l-.7.7M9 11.5l-.7.7a2.5 2.5 0 0 1-3.5-3.5l.7-.7" /></svg>
      </button>
      <button type="button" onClick={clearInlineFormatting} title="Clear formatting" style={toolbarBtn}>
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d="M3 3l10 10M8 3h5l-6 6M4 13h8" /></svg>
      </button>
    </div>
  );

  // Close the slash menu on any click outside it (menu items themselves use onMouseDown
  // + preventDefault so picking one doesn't blur the textarea and trigger this first).
  useEffect(() => {
    if (!slash) return;
    const h = (e) => { if (!e.target.closest("[data-slash-menu]") && e.target !== contentRef.current) setSlash(null); };
    document.addEventListener("mousedown", h);
    return () => document.removeEventListener("mousedown", h);
  }, [slash]);

  // Same pattern for the toolbar's text-color/highlight swatch popover.
  useEffect(() => {
    if (!colorMenuOpen) return;
    const h = (e) => { if (!e.target.closest("[data-color-menu]")) setColorMenuOpen(null); };
    document.addEventListener("mousedown", h);
    return () => document.removeEventListener("mousedown", h);
  }, [colorMenuOpen]);

  const toB64 = (file) => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result.split(",")[1]); r.onerror = rej; r.readAsDataURL(file); });

  // Drop files (photos of paper notes, PDFs, docs) and transcribe every word into a note — nothing removed.
  const transcribeFiles = async (fileList) => {
    const files = Array.from(fileList || []);
    if (!files.length || transcribing) return;
    setTranscribing(true);
    // Whatever you upload here also lands in the Resource Bin — one place all your files
    // live, no matter which page you dropped them into.
    if (setBinFiles) {
      const stamp = new Date().toLocaleDateString();
      const newFiles = files.map((f, i) => ({ id: "f" + Date.now() + i, name: f.name, size: f.size, type: f.type, url: URL.createObjectURL(f), file: f, dataUrl: null, annotation: "", marks: [], folder: "", added: stamp }));
      setBinFiles(prev => [...newFiles, ...prev]);
      // Fills in each file's persistable content in the background — see fileToDataUrl's
      // comment for why this is what actually keeps it in the bin across a reload.
      newFiles.forEach(nf => {
        fileToDataUrl(nf.file).then(dataUrl => {
          setBinFiles(prev => prev.map(x => x.id === nf.id ? { ...x, dataUrl } : x));
        }).catch(() => {});
      });
    }
    const guide = "You are a faithful transcriber, not a summarizer. Transcribe ALL of the text exactly as it appears and keep every detail — every word, number, heading, bullet, list, label, and formula. Do NOT summarize, shorten, rephrase, reorder, correct, or leave anything out. Preserve the original structure. You may start a clear section heading line with \"## \" and list items with \"• \", but otherwise keep the wording verbatim. Output only the transcription as plain text. If the photo or page image looks rotated or sideways, mentally reorient it and transcribe it correctly anyway — never respond as if it's unreadable just because of its orientation.";
    const audioGuide = "You are a faithful transcriber, not a summarizer. Transcribe the ENTIRE spoken content word-for-word, like a lecture transcript — every sentence, in order, nothing paraphrased or condensed. If a speaker writes or reads out headings/sections, you may start those lines with \"## \"; otherwise write it as it's spoken. Do NOT summarize, skip filler, or leave anything out.";
    let made = 0;
    for (const file of files) {
      try {
        const kind = fileKind(file);
        const title = (file.name || "Transcribed note").replace(/\.[^/.]+$/, "");
        let content = "";
        const tooLarge = mediaTooLargeReason(file, kind);
        if (tooLarge) { addNotification(tooLarge); continue; }
        if (isMediaKind(kind)) {
          const noun = mediaNoun(kind);
          const { base64: b64, mediaType } = kind.image
            ? await resizeImageForAI(file)
            : { base64: await toB64(file), mediaType: file.type };
          const resp = await fetch(AI_ENDPOINT, {
            method: "POST", headers: await aiHeaders(),
            body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 2200, system: kind.image ? guide : audioGuide,
              messages: [{ role: "user", content: [{ type: kind.image ? "image" : "media", source: { type: "base64", media_type: mediaType, data: b64 } }, { type: "text", text: kind.image ? "Transcribe every word of text in this image exactly, keeping all information and structure. Do not summarize." : `Transcribe this ${noun} word-for-word. Do not summarize.` }] }] }),
          });
          const data = await resp.json();
          if (!resp.ok) throw new Error(data?.error?.message || "transcription failed");
          content = (data.content?.[0]?.text || "").trim();
        } else {
          // Text-based files: the extracted text IS the transcription — keep it verbatim.
          const unsupported = unsupportedFormatReason(file.file || file);
          if (unsupported) { addNotification(unsupported); continue; }
          content = (await extractFileText(file.file || file) || "").trim();
          if (!content && kind.label === "PDF") {
            // No text layer — a scan/photo saved as PDF; see scannedPdfPageImages. Transcribe
            // the rendered pages the same way a plain photo above already gets transcribed.
            const images = await scannedPdfPageImages(file.file || file);
            if (images.length) {
              const blocks = images.map(img => ({ type: "image", source: { type: "base64", media_type: "image/png", data: img } }));
              const resp = await fetch(AI_ENDPOINT, {
                method: "POST", headers: await aiHeaders(),
                body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 2200, system: guide,
                  messages: [{ role: "user", content: [...blocks, { type: "text", text: "Transcribe every word of text in these scanned page images exactly, keeping all information and structure. Do not summarize." }] }] }),
              });
              const data = await resp.json();
              if (!resp.ok) throw new Error(data?.error?.message || "transcription failed");
              content = (data.content?.[0]?.text || "").trim();
            }
          }
        }
        if (!content) { addNotification(`Couldn't read text from "${file.name}"`); continue; }
        // The filename itself is a bad title — "bio_and_also_protists_notes-FINAL(2)" is what a
        // phone or a download actually names a file, not what a person would call the note. Ask
        // for a short, clean title from what the content is actually about instead, falling
        // back to the cleaned-up filename only if that call fails for some reason.
        const cleanTitle = await callAI(
          "You write short, clean titles for study notes — 2 to 6 words, Title Case, based on what the content is actually about. Never reuse the raw filename (which is often just mashed-together words with underscores, dashes, or version numbers, not a real title) and never include a file extension. Output ONLY the title, nothing else — no quotes, no punctuation at the end.",
          `Filename: "${file.name}"\n\nContent:\n${content.slice(0, 1500)}`,
          30
        ).catch(() => "");
        const finalTitle = (cleanTitle && cleanTitle.trim().replace(/^["']|["']$/g, "").slice(0, 80)) || title;
        const note = { id: "n" + Date.now() + made, title: finalTitle, content, updated: new Date().toLocaleDateString() };
        setNotes(prev => [note, ...prev]);
        trackEvent("note_created", { source: "notes_transcribe" });
        made++;
      } catch { addNotification(`Couldn't transcribe "${file.name}"`); }
    }
    if (made) { addXP(10 * made); if (soundOn) playSound("chime"); addNotification(`${made} note${made > 1 ? "s" : ""} added from your files`); }
    setTranscribing(false);
  };
  // Dropping anywhere on the Notes page stages it for transcribing, same as the dedicated
  // drop box below — no need to land the file precisely inside that small box.
  const { active: pageDropActive, zoneProps: pageDropZoneProps } = usePageFileDrop((dataTransfer) => {
    filesFromDataTransfer(dataTransfer).then(files => files.length && setPendingFiles(files));
  });

  const WRITER_SYSTEM = "You are an expert writing assistant helping a student write essays, stories, articles, letters, or any long-form piece. You write clear, well-structured, natural-sounding prose suited to the piece's apparent level, purpose, and existing voice — never generic filler. When asked to rewrite, continue, or draft text, output ONLY the requested text: no preamble like \"Here's a rewrite:\", no explanation, no surrounding quotation marks, unless the student explicitly asked for commentary or feedback instead.";

  const onEditorSelect = () => {
    const el = contentRef.current;
    if (!el) return;
    let start = el.selectionStart, end = el.selectionEnd;
    if (end <= start) { setSelection(null); return; }
    // Snap to whole-word boundaries — an imprecise drag that starts or ends mid-word would
    // otherwise hand the AI a cut-off word, which then shows up cut off again once an edit is
    // spliced back into that exact range.
    while (start > 0 && /\w/.test(content[start - 1])) start--;
    while (end < content.length && /\w/.test(content[end])) end++;
    setSelection({ text: content.slice(start, end), start, end });
  };

  // Reveals text into the note gradually, the way the Tutor's chat already types as it
  // "thinks" — never a silent wait followed by a sudden wall of text. Splices into the frozen
  // [start,end) range (a zero-width cursor position, or an existing selection being replaced).
  const revealIntoNote = async (full, start, end) => {
    const before = content.slice(0, start);
    const after = content.slice(end);
    const tokens = full.split(/(\s+)/); // keep whitespace so spacing is preserved
    let acc = "";
    for (let k = 0; k < tokens.length; k++) {
      acc += tokens[k];
      setContent(before + acc + after);
      if (tokens[k].trim()) await new Promise(r => setTimeout(r, 14 + Math.random() * 18));
    }
    const el = contentRef.current;
    const caretAt = before.length + acc.length;
    requestAnimationFrame(() => { if (el) { el.focus(); el.setSelectionRange(caretAt, caretAt); } });
  };

  // Generates content straight into the note at the cursor, revealed progressively — for
  // "Continue writing," "Write a sentence," and "Write a paragraph," which are about producing
  // more of the actual piece, not chatting about it.
  // A hard backstop on length — the model doesn't always stop where the prompt asks it to
  // ("one sentence" can still come back as a whole paragraph), so "Write a sentence" and
  // "Write a paragraph" need to actually cut it off there, not just hope the instruction is
  // followed, or they end up producing several paragraphs' worth ("an entire story") instead.
  const truncateToUnit = (text, unit) => {
    if (unit === "sentence") {
      const m = text.match(/^[\s\S]*?[.!?](?=\s|$)/);
      return (m ? m[0] : text).trim();
    }
    if (unit === "paragraph") {
      const firstBreak = text.search(/\n\s*\n/);
      return (firstBreak === -1 ? text : text.slice(0, firstBreak)).trim();
    }
    return text.trim();
  };
  const writeIntoNote = async (instruction, action, maxTokens = 400, unit = null) => {
    if (writerBusy) return;
    const el = contentRef.current;
    const pos = el ? el.selectionStart : content.length;
    const before = content.slice(Math.max(0, pos - 3000), pos); // bounded context, no need to send the whole note
    setWriterBusy(true);
    try {
      const result = await callAI(WRITER_SYSTEM, `Title: "${title || "Untitled"}"\n\n${instruction} Match the existing tone, style, and topic. Do not repeat any of the existing text.\n\nExisting draft so far (may be empty — write from the very start if so):\n"""${before}"""`, maxTokens);
      let cleaned = result.trim().replace(/^"""|"""$/g, "");
      if (unit) cleaned = truncateToUnit(cleaned, unit);
      const needsSpace = before && !/[\s\n]$/.test(before) && !/^[\s\n]/.test(cleaned);
      await revealIntoNote((needsSpace ? " " : "") + cleaned, pos, pos);
      trackEvent("writing_mode_action", { action });
    } catch { addNotification("Couldn't reach the AI — try again."); }
    setWriterBusy(false);
  };
  const continueWriting = () => writeIntoNote("Continue writing naturally from exactly where this leaves off — write the next 1-3 sentences (or finish the thought, if it's mid-sentence).", "continue", 350);
  const writeSentence = () => writeIntoNote("Write EXACTLY one sentence — a single sentence only, continuing naturally from here. Stop immediately after the first period, question mark, or exclamation point. Do not write a second sentence.", "write_sentence", 100, "sentence");
  const writeParagraph = () => writeIntoNote("Write EXACTLY one paragraph — a single paragraph only, roughly 3-6 sentences, continuing naturally from here. Do not start a second paragraph.", "write_paragraph", 350, "paragraph");
  const writeIntro = () => writeIntoNote("Write EXACTLY one strong opening paragraph for this piece — a single paragraph only, based on the title and whatever draft exists so far.", "write_intro", 350, "paragraph");

  // Reveals a reply into the AI Writer chat gradually — same typewriter as revealIntoNote,
  // just targeting a chat bubble instead of the note body.
  const revealWriterReply = async (full) => {
    setWriterMessages(prev => [...prev, { role: "assistant", text: "", streaming: true }]);
    const tokens = full.split(/(\s+)/);
    let acc = "";
    for (let k = 0; k < tokens.length; k++) {
      acc += tokens[k];
      const isLast = k === tokens.length - 1;
      setWriterMessages(prev => {
        const c = [...prev];
        if (c.length) c[c.length - 1] = { ...c[c.length - 1], text: acc, streaming: !isLast };
        return c;
      });
      if (tokens[k].trim()) await new Promise(r => setTimeout(r, 14 + Math.random() * 18));
    }
  };

  // Sidebar chat — scoped to the note's current draft, so the AI Writer already knows what
  // you're working on instead of needing it pasted in every time. When text is highlighted in
  // the editor, it's included as context too — the student can just ask a question about it
  // ("what's confusing about this?") or tell the AI Writer to change it ("make this more
  // formal"), the same input either way, no separate edit buttons needed.
  const sendWriterMessage = async (textOverride) => {
    const text = (textOverride ?? writerInput).trim();
    if (!text || writerBusy) return;
    const sel = selection;
    setWriterMessages(prev => [...prev, { role: "user", text }]);
    setWriterInput("");
    setWriterBusy(true);
    try {
      const history = writerMessages.map(m => ({ role: m.role, content: m.text }));
      const titleCtx = `The student is writing a note titled "${title || "Untitled"}".`;
      const draftCtx = `Current draft so far (may be empty):\n"""${content.slice(0, 4000)}"""`;
      const prompt = sel && sel.text.trim()
        ? `${titleCtx}\n${draftCtx}\n\nThe student has this exact text highlighted in their note:\n"""${sel.text}"""\n\nTheir message: ${text}\n\nIf their message is an instruction to edit, rewrite, fix, or otherwise change the highlighted text, respond with ONLY the replacement text wrapped exactly like this: <selection_edit>the rewritten text here</selection_edit> — nothing before or after the tags. If their message is instead a question or a request for feedback/discussion about the highlighted text, just answer normally in plain text with no tags.`
        : `${titleCtx}\n${draftCtx}\n\n${text}`;
      const result = await callAI(WRITER_SYSTEM, prompt, 1500, history);
      const editMatch = result.match(/<selection_edit>([\s\S]*?)<\/selection_edit>/);
      if (editMatch && sel) {
        await revealIntoNote(editMatch[1].trim(), sel.start, sel.end);
        setWriterMessages(prev => [...prev, { role: "assistant", text: "Updated the highlighted text in your note." }]);
        setSelection(null);
      } else {
        await revealWriterReply(result.trim());
      }
      trackEvent("writing_mode_action", { action: sel ? "selection_chat" : "chat" });
    } catch {
      setWriterMessages(prev => [...prev, { role: "assistant", text: "Sorry, I couldn't reach the AI just now — try again." }]);
    }
    setWriterBusy(false);
  };
  // Turns the student's rough, short instruction into a clearer, more detailed prompt before
  // it's ever sent — the "enhance my prompt" the student asked for.
  const enhancePrompt = async () => {
    const draft = writerInput.trim();
    if (!draft || enhancing) return;
    setEnhancing(true);
    try {
      const result = await callAI(
        "You turn a student's short, rough instruction into a clear, specific, detailed prompt for a writing assistant — the kind of prompt that gets a much better result. Keep their original intent and any details they already gave; just make it more specific and complete (length, tone, structure, or key points to cover, whenever that would plausibly help). Return ONLY the rewritten prompt, nothing else.",
        draft, 300
      );
      setWriterInput(result.trim());
    } catch { addNotification("Couldn't enhance that prompt — try again."); }
    setEnhancing(false);
  };
  // Manual paste from a chat reply — inserted right at wherever the cursor currently is,
  // instantly (it's already visible in the chat, so there's nothing left to reveal).
  const insertWriterReply = (text) => {
    const el = contentRef.current;
    const pos = el ? el.selectionStart : content.length;
    setContent(content.slice(0, pos) + text + content.slice(pos));
    const caretAt = pos + text.length;
    requestAnimationFrame(() => { if (el) { el.focus(); el.setSelectionRange(caretAt, caretAt); } });
    addNotification("Inserted into your note.");
  };

  // Clicking a note drops you straight into edit mode (Save + Share sit top-right there);
  // the card's "View" button passes edit=false to open the read-only view instead.
  const openNote = (n, edit = true) => { setActiveNote(n); setTitle(n.title); setContent(n.content); setEditing(edit); setWriterMessages([]); setWriterInput(""); setSelection(null); };
  const newNote = () => { setActiveNote({}); setTitle(""); setContent(""); setEditing(true); setWriterMessages([]); setWriterInput(""); setSelection(null); };
  const closeNote = () => { setActiveNote(null); setShareTarget(null); setWriterMessages([]); setWriterInput(""); setSelection(null); };
  const save = () => {
    if (!title.trim()) { addNotification("Give your note a title first."); return; }
    const stamp = new Date().toLocaleDateString();
    if (activeNote?.id) {
      const updated = { ...activeNote, title, content, updated: stamp };
      setNotes(prev => prev.map(n => n.id === activeNote.id ? updated : n));
      setActiveNote(updated);
    } else {
      const created = { id: "n" + Date.now(), title, content, updated: stamp };
      setNotes(prev => [created, ...prev]);
      trackEvent("note_created", { source: "notes_manual" });
      setActiveNote(created);
    }
    setEditing(false); if (soundOn) playSound("save"); addNotification("Note saved!");
  };

  // Print a clean, styled copy in a new tab — same window.open + write + print pattern as
  // WorksheetModal's printWorksheet, styled for paper rather than the app's theme. This is also
  // how a student gets a PDF of the note: every browser's print dialog offers "Save as PDF" as
  // a destination, so a dedicated PDF-export path would just be this same output a second way.
  const printNote = () => {
    const esc = (s) => String(s || "").replace(/[&<>]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
    const html = `<!doctype html><html><head><meta charset="utf-8"><title>${esc(title || "Note")}</title>
      <link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/katex@0.18.4/dist/katex.min.css">
      <style>
      *{box-sizing:border-box}body{font-family:Georgia,'Times New Roman',serif;color:#111;margin:48px;line-height:1.6}
      h1{font-size:22px;margin:0 0 4px}h2{font-size:18px;margin:18px 0 6px}h3{font-size:15px;margin:16px 0 6px}
      p{margin:6px 0}ul,ol{padding-left:24px;margin:6px 0}li{margin:4px 0}
      blockquote{border-left:3px solid #999;padding-left:12px;margin:8px 0;font-style:italic;color:#333}
      .callout{background:#f3f4f6;border-radius:8px;padding:10px 12px;margin:8px 0}
      hr{border:none;border-top:1px solid #999;margin:16px 0}
      .meta{font-size:12px;color:#555;border-bottom:2px solid #111;padding-bottom:8px;margin:6px 0 16px}
      @media print{body{margin:24px}}</style></head><body>
      <h1>${esc(title || "Untitled")}</h1>
      ${activeNote?.updated ? `<div class="meta">Last updated: ${esc(activeNote.updated)}</div>` : ""}
      ${noteContentToPrintHtml(content, latexMode)}</body></html>`;
    const w = window.open("", "_blank");
    if (!w) { addNotification("Please allow pop-ups to print this note."); return; }
    w.document.write(html); w.document.close(); w.focus();
    setTimeout(() => { try { w.print(); } catch { /* user can print manually */ } }, 300);
  };

  // A plain, portable .txt copy — formatting tags stripped since plain text can't show them
  // anyway. For a formatted copy, Print (above) -> "Save as PDF" is the richer option.
  const downloadNoteAsText = () => {
    const plain = String(content || "").replace(/\{\{\/?\w+(?::[^}]*)?\}\}/g, "");
    const heading = title || "Untitled";
    const blob = new Blob([`${heading}\n${"=".repeat(heading.length)}\n\n${plain}`], { type: "text/plain" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${heading.replace(/[^\w \-]/g, "").trim() || "note"}.txt`;
    document.body.appendChild(a); a.click(); a.remove();
    URL.revokeObjectURL(url);
  };

  // Publish/unpublish the share menu's note and tag its subject — applies immediately, no
  // separate Save step. Also keeps activeNote in sync when it's the same note.
  const setNotePublic = (isPublic) => {
    if (!shareTarget?.id) { addNotification("Save the note first before publishing it."); return; }
    setNotes(prev => prev.map(n => n.id === shareTarget.id ? { ...n, public: isPublic } : n));
    setShareTarget(prev => ({ ...prev, public: isPublic }));
    if (activeNote?.id === shareTarget.id) setActiveNote(prev => ({ ...prev, public: isPublic }));
    addNotification(isPublic ? "Note is now public — visible to others in Explore." : "Note set to private.");
  };
  const setNoteSubject = (subject) => {
    if (!shareTarget?.id) return;
    setNotes(prev => prev.map(n => n.id === shareTarget.id ? { ...n, subject } : n));
    setShareTarget(prev => ({ ...prev, subject }));
    if (activeNote?.id === shareTarget.id) setActiveNote(prev => ({ ...prev, subject }));
  };

  // The share menu overlay — a subject picker plus the public/private toggle for whichever
  // note setShareTarget was called with. Rendered by both the list and the note views.
  const renderShareMenu = () => shareMenu.rendered && (
    <div onClick={() => setShareTarget(null)} style={{ position: "fixed", inset: 0, zIndex: 400, background: "rgba(0,0,0,0.55)", display: "flex", alignItems: "center", justifyContent: "center", padding: 20, animation: `${shareMenu.closing ? "backdropOut" : "backdropIn"} 0.2s ease both` }}>
      <div onClick={e => e.stopPropagation()} style={{ width: "min(440px, 100%)", maxHeight: "85vh", overflowY: "auto", background: T.surface, border: `1px solid ${T.border}`, borderRadius: 20, padding: 22, boxShadow: "var(--sh-lg)", animation: `${shareMenu.closing ? "modalOut" : "modalIn"} 0.22s cubic-bezier(.22,.61,.36,1) both` }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: 16 }}>
          <div style={{ fontWeight: 700, fontSize: 18, color: T.text }}>Share note</div>
          <button onClick={() => setShareTarget(null)} style={{ background: "none", border: "none", cursor: "pointer", color: T.textMuted, fontSize: 20, lineHeight: 1, padding: 4 }}>×</button>
        </div>
        {!shareTarget?.id && (
          <div style={{ fontSize: 12, color: T.textMuted, marginBottom: 12, lineHeight: 1.5 }}>
            Save this note first (the Save button) to give it a subject or make it public.
          </div>
        )}
        <div style={{ fontSize: 11, fontWeight: 600, color: T.textMuted, marginBottom: 6 }}>Subject</div>
        <div style={{ marginBottom: 16 }}>
          <SearchableSelect col={col} isDark={isDark} T={T} value={shareTarget?.subject} onChange={setNoteSubject} options={SUBJECT_OPTIONS} placeholder="Choose a subject — helps you and others find it..." />
        </div>
        <div style={{ fontWeight: 700, fontSize: 13, color: T.text, marginBottom: 4 }}>Share this note</div>
        <div style={{ fontSize: 11, color: T.textMuted, marginBottom: 12 }}>Public notes show up for other students in Explore (searchable by the subject above). Private notes stay just for you.</div>
        <div style={{ display: "flex", gap: 8 }}>
          <button onClick={() => setNotePublic(false)} style={{ flex: 1, padding: "8px 12px", borderRadius: 10, border: "none", cursor: "pointer", fontSize: 12, fontWeight: 700, background: !shareTarget?.public ? col.primary : (isDark ? col.primary + "1f" : T.surface2), color: !shareTarget?.public ? "#fff" : T.text }}>Private</button>
          <button onClick={() => setNotePublic(true)} style={{ flex: 1, padding: "8px 12px", borderRadius: 10, border: "none", cursor: "pointer", fontSize: 12, fontWeight: 700, background: shareTarget?.public ? col.primary : (isDark ? col.primary + "1f" : T.surface2), color: shareTarget?.public ? "#fff" : T.text }}>Public</button>
        </div>
      </div>
    </div>
  );

  // Turn a note into an appropriately-sized flashcard set (count scales with the notes).
  // Accepts either one note or (when several are selected and Generate Terms is clicked on any
  // one of them) an array — same "acts on the whole selection, not just the card that was
  // clicked" pattern the Resource Bin's Generate already uses for a multi-file selection.
  const makeCards = async (noteOrGroup) => {
    const group = Array.isArray(noteOrGroup) ? noteOrGroup : [noteOrGroup];
    const primary = group[0];
    const multi = group.length > 1;
    setWorking(primary.id); setReady(null);
    try {
      const material = multi
        ? group.map((n, i) => `Note ${i + 1}: "${n.title}"\n\n${n.content || "(no body text)"}`).join("\n\n---\n\n")
        : `Title: "${primary.title}"\n\nNotes:\n${primary.content || "(no body text)"}`;
      const aiText = await callAI(
        `You turn a student's notes into a single flashcard deck${multi ? " covering ALL of the notes provided together, labeled Note 1, 2, ..." : ""}. Make as many cards as the notes actually warrant — one for each distinct term, fact, definition, date, formula, or concept in the notes. Short notes may yield only a few cards; dense notes may yield 15-20 or more. Do not pad to a number and do not force a fixed count. Each definition is 1-2 clear sentences based on the notes. ` + NO_HALLUCINATION_RULE + " Return ONLY a JSON array: [{\"term\":\"...\",\"def\":\"...\"}]. No markdown, no extra text. " + MATH_LATEX_RULE,
        `${material}\n\nTurn ${multi ? "these notes" : "these notes"} into an appropriately sized flashcard deck.`,
        multi ? 3000 : 2000
      );
      let cards = parseAiJson(aiText);
      cards = await factCheckAgainstSource(cards, { text: material });
      if (!cards.length) throw new Error("no cards");
      const title = multi ? `${group.length} Notes` : primary.title;
      const set = {
        id: "s" + Date.now(), title, subject: "Other", folder: "From Notes", color: "#a78bfa",
        cards: cards.map((c, i) => ({ id: "c" + Date.now() + i, term: c.term, def: c.def, confidence: 0 })),
      };
      setSets(prev => [set, ...prev]);
      trackEvent("set_created", { source: "notes_generate_terms", cardCount: set.cards.length, multiNote: multi });
      addXP(20);
      setReady({ noteId: primary.id, set });
      addNotification(`Made ${set.cards.length} cards from ${multi ? `${group.length} notes` : `"${primary.title}"`} — pick a study mode on its card in Notes, or find it in Sets.`);
    } catch {
      addNotification(multi ? "Couldn't turn those notes into cards — try adding more detail." : "Couldn't turn that note into cards — try adding more detail.");
    }
    setWorking(null);
  };

  // Studying a set made from a note should return the student to Notes when they finish, not to Sets.
  const study = (set, mode) => { setActiveSet(set); setStudyMode(mode); setStudyReturnTo && setStudyReturnTo("notes"); navigate("study"); };
  const modes = [
    { id: "flashcards", label: "Flashcards", desc: "Flip through cards and rate how well you know each one." },
    { id: "test",       label: "Test", desc: "A multiple-choice test — questions and answers are shuffled every attempt." },
    { id: "match",      label: "Match", desc: "Race the clock to pair every term with its definition." },
    { id: "learn",      label: "Learn", desc: "Type each definition from memory to lock it in." },
  ];

  if (activeNote !== null) return (
    <div style={{ padding: 24, paddingBottom: mobile && editing ? "45vh" : 24, maxWidth: writingMode && editing ? 1120 : 720, margin: "0 auto" }}>
      <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 12, gap: 8, flexWrap: "wrap" }}>
        <button onClick={closeNote} style={{ background: "none", border: "none", cursor: "pointer", color: col.primary, fontWeight: 600, fontSize: 13 }}>Back</button>
        {editing
          ? <div style={{ display: "flex", gap: 8 }}>
              <Btn col={col} variant={writingMode ? "primary" : "secondary"} onClick={() => setWritingMode(w => !w)}>Writing Mode</Btn>
              <Btn col={col} onClick={save}>Save</Btn>
            </div>
          : <div style={{ display: "flex", gap: 8, flexWrap: "wrap", justifyContent: "flex-end" }}>
              {activeNote.id && <Btn col={col} onClick={() => openNoteInTutor(activeNote.id)}>Tutor</Btn>}
              <Btn col={col} variant="secondary" onClick={printNote}>Print</Btn>
              <Btn col={col} variant="secondary" onClick={downloadNoteAsText}>Download</Btn>
              <Btn col={col} variant="secondary" onClick={() => setEditing(true)}>Edit</Btn>
            </div>}
      </div>
      {editing ? (
        <div style={{ display: "flex", gap: 20, alignItems: "flex-start", flexWrap: "wrap" }}>
        <div style={{ flex: "10 1 380px", minWidth: 0 }}>
        <input value={title} onChange={e => setTitle(e.target.value)} placeholder="Note title..." style={{ width: "100%", padding: "12px 0", fontSize: 22, fontWeight: 800, border: "none", outline: "none", background: "transparent", marginBottom: 8, color: T.text }} />
        <div style={{ height: 1, background: T.border, marginBottom: 12 }} />
        {toolbar}
        {writingMode && (
          <div style={{ display: "flex", flexWrap: "wrap", gap: 6, alignItems: "center", marginBottom: 10 }}>
            <button type="button" onClick={continueWriting} disabled={writerBusy} style={{ ...writingBtn, background: col.primary, color: "#fff", opacity: writerBusy ? 0.6 : 1 }}>Continue writing</button>
            <button type="button" onClick={writeSentence} disabled={writerBusy} style={{ ...writingBtn, background: isDark ? col.primary + "1f" : T.surface2, color: col.primary, opacity: writerBusy ? 0.6 : 1 }}>Write a sentence</button>
            <button type="button" onClick={writeParagraph} disabled={writerBusy} style={{ ...writingBtn, background: isDark ? col.primary + "1f" : T.surface2, color: col.primary, opacity: writerBusy ? 0.6 : 1 }}>Write a paragraph</button>
            {writerBusy && <span style={{ display: "flex", gap: 4, alignItems: "center" }}>{thinkingDots(5)}</span>}
          </div>
        )}
        <textarea
          ref={contentRef}
          value={content}
          onChange={onContentChange}
          onKeyDown={onContentKeyDown}
          onSelect={onEditorSelect}
          onMouseUp={onEditorSelect}
          onKeyUp={onEditorSelect}
          placeholder="Start writing, or type / for commands..."
          style={{ width: "100%", minHeight: mobile ? "30vh" : "60vh", padding: 0, fontSize: 14, lineHeight: 1.8, border: "none", outline: "none", background: "transparent", resize: "none", overflow: "hidden", color: T.text }}
        />
        {slash && (
          <SlashMenu items={slashItems} selected={slash.selected} x={slash.x} y={slash.y} col={col} isDark={isDark} T={T} onPick={pickSlashCommand} />
        )}
        <input
          ref={imageInputRef} type="file" accept="image/*" style={{ display: "none" }}
          onChange={e => { onImagePicked(e.target.files[0]); e.target.value = ""; }}
        />
        </div>
        {writingMode && (
          <div style={{ flex: mobile ? "1 1 100%" : "6 1 280px", minWidth: mobile ? "100%" : 260, maxWidth: mobile ? "100%" : 340, background: T.surface, border: `1px solid ${T.border}`, borderRadius: 14, padding: 14, display: "flex", flexDirection: "column", ...(mobile ? {} : { position: "sticky", top: 20, maxHeight: "80vh" }) }}>
            <div style={{ fontWeight: 700, fontSize: 14, color: T.text, marginBottom: 6 }}>AI Writer</div>
            <div style={{ fontSize: 11, color: T.textMuted, marginBottom: 10, lineHeight: 1.4 }}>Highlight text in your note, then ask a question about it or tell the AI Writer to change it — or just keep chatting about what you are writing.</div>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginBottom: 10 }}>
              <button type="button" onClick={() => sendWriterMessage("Brainstorm a few different angles or ideas I could take this piece in, based on the title and draft so far.")} style={writerQuickBtn}>Brainstorm ideas</button>
              <button type="button" onClick={() => sendWriterMessage("Write a clear outline for this piece based on what I have so far (or just the title, if the draft is still empty).")} style={writerQuickBtn}>Outline this</button>
              <button type="button" onClick={writeIntro} disabled={writerBusy} style={writerQuickBtn}>Write an intro</button>
              <button type="button" onClick={() => sendWriterMessage("Proofread the whole draft so far and list the grammar, spelling, and style issues you find, with fixes for each.")} style={writerQuickBtn}>Proofread whole note</button>
            </div>
            {selection && (
              <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 8, padding: "6px 8px", borderRadius: 8, background: isDark ? col.primary + "14" : T.surface2, fontSize: 11, color: T.textMuted }}>
                <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>Selected: &quot;{selection.text}&quot;</span>
                <button type="button" onClick={() => setSelection(null)} style={{ background: "none", border: "none", cursor: "pointer", color: T.textMuted, fontSize: 14, lineHeight: 1, flexShrink: 0 }}>&times;</button>
              </div>
            )}
            <div style={{ flex: 1, overflowY: "auto", display: "flex", flexDirection: "column", gap: 8, marginBottom: 10, minHeight: 80 }}>
              {writerMessages.length === 0 && <div style={{ fontSize: 12, color: T.textMuted, fontStyle: "italic" }}>No messages yet — ask something below, or try a quick action above.</div>}
              {writerMessages.map((m, i) => (
                <div key={i} style={{ alignSelf: m.role === "user" ? "flex-end" : "flex-start", maxWidth: "92%", background: m.role === "user" ? col.primary : (isDark ? col.primary + "14" : T.surface2), color: m.role === "user" ? "#fff" : T.text, borderRadius: 10, padding: "8px 10px", fontSize: 12.5, lineHeight: 1.5 }}>
                  {m.role === "user" ? <span style={{ whiteSpace: "pre-wrap" }}>{m.text}</span> : <>{renderAiMessage(m.text, T, col)}{m.streaming && <span className="caret" />}</>}
                  {m.role === "assistant" && !m.streaming && m.text && (
                    <div style={{ marginTop: 6 }}>
                      <button type="button" onClick={() => insertWriterReply(m.text)} style={{ background: "none", border: "none", padding: 0, color: isDark ? "#fff" : col.primary, fontSize: 11, fontWeight: 700, cursor: "pointer", textDecoration: "underline" }}>Insert into note</button>
                    </div>
                  )}
                </div>
              ))}
              {writerThinking && <span style={{ display: "flex", gap: 4, alignItems: "center", padding: "2px 0" }}>{thinkingDots(6)}</span>}
            </div>
            <textarea
              value={writerInput}
              onChange={e => setWriterInput(e.target.value)}
              placeholder="Ask the AI Writer anything..."
              rows={2}
              onKeyDown={e => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); sendWriterMessage(); } }}
              style={{ width: "100%", boxSizing: "border-box", resize: "none", padding: 8, borderRadius: 8, border: `1px solid ${T.border}`, background: T.inputBg, color: T.inputColor, fontSize: 12.5, marginBottom: 6, fontFamily: "inherit" }}
            />
            <div style={{ display: "flex", gap: 6 }}>
              <button type="button" onClick={enhancePrompt} disabled={enhancing || !writerInput.trim()} title="Rewrite your instruction into a clearer, more detailed prompt first" style={{ flex: 1, padding: "7px 8px", borderRadius: 8, border: `1px solid ${T.border}`, background: "none", color: col.primary, fontSize: 11.5, fontWeight: 700, cursor: "pointer", opacity: enhancing || !writerInput.trim() ? 0.5 : 1 }}>{enhancing ? "Enhancing…" : "Enhance prompt"}</button>
              <Btn col={col} onClick={() => sendWriterMessage()} disabled={writerBusy || !writerInput.trim()} style={{ padding: "7px 14px", fontSize: 12.5, minHeight: 0 }}>Send</Btn>
            </div>
          </div>
        )}
        </div>
      ) : (<>
        <div style={{ fontSize: 26, fontWeight: 800, color: T.text, marginBottom: 4 }}>{title || "Untitled"}</div>
        {activeNote.updated && <div style={{ fontSize: 12, color: T.textMuted, marginBottom: 14 }}>{activeNote.updated}</div>}
        <div style={{ height: 1, background: T.border, marginBottom: 16 }} />
        <div onMouseUp={onSelect} onTouchEnd={onSelect}>
          {content.trim()
            ? <NoteText text={content} color={T.text} headingColor={col.primary} marks={activeNote.marks || []} onMarkClick={(mark, e) => { setMarkPopoverPos({ x: e.clientX, y: e.clientY }); setOpenMarkId(mark.id); }} />
            : <div style={{ fontSize: 14, color: T.textMuted }}>This note is empty. Tap Edit to add something.</div>}
        </div>
        <div style={{ fontSize: 11, color: T.textMuted, marginTop: 18, fontStyle: "italic" }}>Tip: highlight any part of this note to ask the Tutor about it, turn it into a diagram, or save it as a colored annotation with your own comment.</div>
        {sel && (
          <div style={{ position: "fixed", left: Math.min(Math.max(sel.x, 130), (typeof window !== "undefined" ? window.innerWidth : 400) - 130), top: Math.max(sel.y - 48, 8), transform: "translateX(-50%)", zIndex: 55, display: "flex", gap: 6, background: T.surface, border: `1px solid ${T.border}`, borderRadius: 12, padding: 6, boxShadow: "var(--sh-md)" }}>
            <button onClick={() => { sendToTutor(sel.text, "explain"); setSel(null); }} style={{ padding: "6px 12px", background: col.primary, color: "#fff", border: "none", borderRadius: 8, cursor: "pointer", fontSize: 12, fontWeight: 700, whiteSpace: "nowrap" }}>Ask Tutor</button>
            <button onClick={() => { sendToTutor(sel.text, "diagram"); setSel(null); }} style={{ padding: "6px 12px", background: isDark ? col.primary + "22" : col.light, color: col.primary, border: "none", borderRadius: 8, cursor: "pointer", fontSize: 12, fontWeight: 700, whiteSpace: "nowrap" }}>Make a diagram</button>
            <button onClick={() => { addHighlight(sel.text, sel.x, sel.y + 40); setSel(null); }} style={{ padding: "6px 12px", background: isDark ? col.primary + "22" : col.light, color: col.primary, border: "none", borderRadius: 8, cursor: "pointer", fontSize: 12, fontWeight: 700, whiteSpace: "nowrap" }}>Highlight</button>
          </div>
        )}
        {openMarkId && (() => {
          const mark = (activeNote.marks || []).find(m => m.id === openMarkId);
          if (!mark) return null;
          const maxX = (typeof window !== "undefined" ? window.innerWidth : 400) - 100;
          return (
            <NotePopover
              mark={mark} T={T} col={col}
              onUpdate={(id, patch) => updateNoteMarks(prev => prev.map(m => m.id === id ? { ...m, ...patch } : m))}
              onDelete={(id) => updateNoteMarks(prev => prev.filter(m => m.id !== id))}
              onClose={() => setOpenMarkId(null)}
              onAskAI={(m) => { sendToTutor(m.note ? `"${m.text}"\n\nMy note: ${m.note}` : m.text, "explain"); setOpenMarkId(null); }}
              style={{ position: "fixed", left: Math.min(Math.max((markPopoverPos?.x || 100) - 95, 10), maxX), top: (markPopoverPos?.y || 100) + 10 }}
            />
          );
        })()}
      </>)}

      {renderShareMenu()}
    </div>
  );

  return (
    <div {...pageDropZoneProps} style={{ padding: "32px 24px", paddingBottom: mobile ? 96 : 24, maxWidth: "max(720px, 67%)", margin: "0 auto", position: "relative" }}>
      {pageDropActive && (
        <div style={{ position: "fixed", inset: 0, zIndex: 300, display: "flex", alignItems: "center", justifyContent: "center", pointerEvents: "none", background: isDark ? "rgba(0,0,0,0.45)" : "rgba(255,255,255,0.6)" }}>
          <div style={{ padding: "16px 28px", borderRadius: 16, border: `2px dashed ${col.primary}`, background: isDark ? col.primary + "18" : "#fff" }}>
            <div style={{ fontSize: 14.5, fontWeight: 700, color: col.primary }}>Drop to transcribe into a note</div>
          </div>
        </div>
      )}
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 20, gap: 10, flexWrap: "wrap" }}>
        <div className={minimal ? "display-face" : ""} style={{ fontWeight: 700, fontSize: minimal ? 28 : 20, color: T.text }}>Notes</div>
        <div style={{ display: "flex", gap: 8 }}>
          <Btn col={col} variant={selectMode ? "primary" : "secondary"} onClick={() => selectMode ? exitNoteSelectMode() : setSelectMode(true)}>{selectMode ? "Done" : "Select"}</Btn>
          {selectMode && <Btn col={col} variant="secondary" onClick={() => setSelectedNoteIds(new Set(notes.map(n => n.id)))}>Select All</Btn>}
          <Btn col={col} variant="secondary" onClick={() => setAddingFolder(true)}>+ Folder</Btn>
          <Btn col={col} onClick={newNote}>+ New Note</Btn>
        </div>
      </div>

      {/* Bulk-action bar — appears once at least one note is checked. */}
      {selectedNoteIds.size > 0 && (
        <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 14, padding: "8px 8px 8px 14px", background: isDark ? col.primary + "18" : col.light, borderRadius: 10 }}>
          <span style={{ fontSize: 13, fontWeight: 700, color: T.text }}>{selectedNoteIds.size} selected</span>
          <div style={{ position: "relative", marginLeft: "auto" }} data-menu-root>
            <button onClick={(e) => {
              if (bulkMoveOpen) { setBulkMoveOpen(false); return; }
              const r = e.currentTarget.getBoundingClientRect();
              setBulkMovePos({ top: r.bottom + 4, left: r.right - 150 });
              setBulkMoveOpen(true);
            }} style={{ padding: "6px 12px", background: T.surface, border: `1px solid ${T.border}`, borderRadius: 8, cursor: "pointer", fontSize: 12, fontWeight: 600, color: T.text }}>Move to folder</button>
            {bulkMoveOpen && createPortal(
              <div data-menu-root style={{ position: "fixed", top: bulkMovePos.top, left: bulkMovePos.left, zIndex: 400, background: T.surface, border: `1px solid ${T.border}`, borderRadius: 10, boxShadow: "var(--sh-lg)", overflow: "hidden", minWidth: 150, maxHeight: 240, overflowY: "auto" }}>
                <button onClick={() => { setBulkMoveOpen(false); bulkMoveNotesToFolder(""); }} style={{ display: "block", width: "100%", textAlign: "left", padding: "9px 14px", background: "none", border: "none", cursor: "pointer", fontSize: 13, color: T.text }}>Unfiled</button>
                {folders.map(f => (
                  <button key={f} onClick={() => { setBulkMoveOpen(false); bulkMoveNotesToFolder(f); }} style={{ display: "block", width: "100%", textAlign: "left", padding: "9px 14px", background: "none", border: "none", cursor: "pointer", fontSize: 13, color: T.text }}>{f}</button>
                ))}
              </div>,
              document.body
            )}
          </div>
          <button onClick={bulkDeleteNotes} style={{ padding: "6px 12px", background: "none", border: "none", cursor: "pointer", fontSize: 12, fontWeight: 600, color: "#ef4444" }}>Delete</button>
          <button onClick={clearNoteSelection} style={{ padding: "6px 12px", background: "none", border: "none", cursor: "pointer", fontSize: 12, fontWeight: 600, color: T.textMuted }}>Cancel</button>
        </div>
      )}

      {addingFolder && (
        <div style={{ display: "flex", gap: 8, marginBottom: 16 }}>
          <Input
            T={T} autoFocus value={newFolderName} onChange={e => setNewFolderName(e.target.value)}
            placeholder="Folder name (shared with your Sets folders)"
            onKeyDown={e => { if (e.key === "Enter") commitNewFolder(); if (e.key === "Escape") { setAddingFolder(false); setNewFolderName(""); } }}
            style={{ flex: 1 }}
          />
          <Btn col={col} onClick={commitNewFolder}>Add</Btn>
          <Btn col={col} variant="ghost" onClick={() => { setAddingFolder(false); setNewFolderName(""); }}>Cancel</Btn>
        </div>
      )}

      {/* Drop paper notes / files to transcribe verbatim into a note — picking, dropping, or
          photographing a file only stages it below; nothing is read until confirmed. */}
      <div
        data-tour="notes"
        onDragOver={e => { e.preventDefault(); setDragOver(true); }}
        onDragLeave={() => setDragOver(false)}
        onDrop={e => { e.preventDefault(); setDragOver(false); filesFromDataTransfer(e.dataTransfer).then(files => files.length && setPendingFiles(files)); }}
        style={{ border: `2px dashed ${dragOver ? col.primary : T.border}`, borderRadius: 16, padding: "20px 18px", textAlign: "center", marginBottom: 20, background: dragOver ? (isDark ? col.primary + "14" : col.light) : T.surface, transition: "all 0.15s" }}
      >
        <input ref={notesFileInputRef} type="file" multiple accept="image/*,.pdf,.docx,.pptx,.xlsx,.xls,.txt,.csv,.md" style={{ display: "none" }} onChange={e => { if (e.target.files.length) setPendingFiles(Array.from(e.target.files)); e.target.value = ""; }} />
        <input ref={notesFolderInputRef} type="file" webkitdirectory="" directory="" mozdirectory="" multiple style={{ display: "none" }} onChange={e => { if (e.target.files.length) setPendingFiles(Array.from(e.target.files)); e.target.value = ""; }} />
        <div style={{ width: 42, height: 42, borderRadius: 12, background: col.primary + "1f", display: "flex", alignItems: "center", justifyContent: "center", margin: "0 auto 10px" }}>
          <svg width="22" height="22" fill="none" stroke={col.primary} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M4 15v3a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-3" /><path d="M11 3v10" /><path d="M7 7l4-4 4 4" /></svg>
        </div>
        {transcribing ? (
          <>
            <div style={{ fontWeight: 700, color: T.text }}>Transcribing your notes<Dots /></div>
            <div style={{ marginTop: 12, display: "flex", gap: 5, justifyContent: "center" }}>
              {[0, 1, 2].map(d => <span key={d} style={{ width: 7, height: 7, borderRadius: "50%", background: col.primary, animation: `bounceDot 1.2s ${d * 0.16}s infinite ease-in-out` }} />)}
            </div>
          </>
        ) : pendingFiles && pendingFiles.length ? (
          <>
            <div style={{ fontWeight: 700, color: T.text }}>{pendingFiles.length} file{pendingFiles.length === 1 ? "" : "s"} ready to transcribe</div>
            <div style={{ fontSize: 12, color: T.textMuted, marginTop: 4, lineHeight: 1.5, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{pendingFiles.map(f => f.name).join(", ")}</div>
            <div style={{ marginTop: 12, display: "flex", gap: 8, justifyContent: "center", flexWrap: "wrap" }}>
              <button type="button" onClick={() => { const files = pendingFiles; setPendingFiles(null); transcribeFiles(files); }} style={{ padding: "8px 16px", background: col.primary, color: "#fff", border: "none", borderRadius: 10, cursor: "pointer", fontSize: 13, fontWeight: 700 }}>Transcribe into note{pendingFiles.length === 1 ? "" : "s"}</button>
              <button type="button" onClick={() => setPendingFiles(null)} style={{ padding: "8px 16px", background: "transparent", color: T.textMuted, border: `1px solid ${T.border}`, borderRadius: 10, cursor: "pointer", fontSize: 13, fontWeight: 600 }}>Cancel</button>
            </div>
          </>
        ) : (
          <>
            <div style={{ fontWeight: 700, color: T.text }}>Drop paper notes, files, or a whole folder here</div>
            <div style={{ fontSize: 12, color: T.textMuted, marginTop: 4, lineHeight: 1.5 }}>Photo of handwritten notes, PDF, Word, or text — we transcribe every word into a note, nothing left out.</div>
            <div style={{ marginTop: 12, display: "flex", gap: 8, justifyContent: "center", flexWrap: "wrap" }}>
              <button
                type="button"
                {...fileOrFolderPress}
                title="Click to pick files — press and hold (or right-click) to pick a whole folder"
                style={{ padding: "8px 16px", background: col.primary, color: "#fff", border: "none", borderRadius: 10, cursor: "pointer", fontSize: 13, fontWeight: 600 }}
              >Choose files</button>
              <button type="button" onClick={() => canUseNativeCamera ? cameraInputRef.current?.click() : setShowCamera(true)} style={{ padding: "8px 16px", background: isDark ? col.primary + "22" : col.light, color: col.primary, border: "none", borderRadius: 10, cursor: "pointer", fontSize: 13, fontWeight: 600 }}>Take a photo</button>
            </div>
          </>
        )}
      </div>
      {(() => {
        // Drag a note onto a folder header (or the Unfiled bar) to file it there — same
        // mechanism and same shared `folders` list as dragging a set in the Library.
        const noteCard = (n, i, borderTop) => {
          const isSelected = selectedNoteIds.has(n.id);
          return (
          <div key={n.id} className={minimal ? "" : "card rise"} data-note-id={n.id}
            onPointerDown={startNoteDrag(n.id, (selectMode && isSelected && selectedNoteIds.size > 1) ? `${selectedNoteIds.size} notes` : n.title)}
            // In Select mode, the whole card toggles it, not just the title/date block below —
            // that inner div's own onClick still handles "open the note" outside Select mode,
            // unchanged. Not guarded: nothing else competes for a click here in Select mode,
            // and the guard was swallowing ordinary clicks whenever a click's natural cursor
            // jitter (trackpads especially) crossed the drag-arm threshold.
            onClick={selectMode ? (e => { if (!e.target.closest("button, a, input, textarea, select")) toggleNoteSelected(n.id); }) : undefined}
            style={minimal ? {
              padding: 14, borderTop: borderTop ? `1px solid ${T.border}` : "none",
              opacity: (draggedNoteId === n.id || (draggedNoteId && selectMode && selectedNoteIds.has(draggedNoteId) && isSelected)) ? 0.4 : 1,
              cursor: selectMode ? "pointer" : "grab", touchAction: "none", userSelect: "none", WebkitUserSelect: "none",
            } : {
              background: T.surface, borderRadius: 16, padding: 16, animationDelay: `${i * 45}ms`,
              opacity: (draggedNoteId === n.id || (draggedNoteId && selectMode && selectedNoteIds.has(draggedNoteId) && isSelected)) ? 0.4 : 1,
              cursor: selectMode ? "pointer" : "grab", touchAction: "none", userSelect: "none", WebkitUserSelect: "none",
            }}>
            {renamingNoteId === n.id ? (
              <input
                autoFocus value={renameDraft} onChange={e => setRenameDraft(e.target.value)}
                onClick={e => e.stopPropagation()}
                onKeyDown={e => { if (e.key === "Enter") commitRenameNote(n.id); if (e.key === "Escape") setRenamingNoteId(null); }}
                onBlur={() => commitRenameNote(n.id)}
                style={{ fontSize: 14, fontWeight: 700, color: T.text, background: T.inputBg, border: `1px solid ${col.primary}`, borderRadius: 6, padding: "3px 6px", outline: "none", marginBottom: 4, width: "100%" }}
              />
            ) : (
              <div onClick={!selectMode ? guardNoteClick(() => openNote(n)) : undefined} style={{ cursor: "pointer" }}>
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  {selectMode && (
                    <button
                      onClick={e => { e.stopPropagation(); toggleNoteSelected(n.id); }}
                      title={isSelected ? "Deselect" : "Select"}
                      style={{
                        width: 20, height: 20, borderRadius: "50%", flexShrink: 0, padding: 0,
                        border: `2px solid ${isSelected ? col.primary : T.border}`, background: isSelected ? col.primary : "transparent",
                        cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center",
                      }}
                    >
                      {isSelected && <svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="#fff" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round"><path d="M2.5 6.3l2.6 2.6L9.5 3.6" /></svg>}
                    </button>
                  )}
                  {/* Title truncates to "…" once it passes half the card width, so a very long
                      title stays a clean one-line preview instead of wrapping. */}
                  <div style={{ fontWeight: 700, fontSize: 14, color: T.text, maxWidth: "50%", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{n.title}</div>
                  {!selectMode && (
                    <button onClick={e => { e.stopPropagation(); startRenameNote(n); }} title="Rename" style={{ width: 22, height: 22, borderRadius: 6, background: "none", border: "none", cursor: "pointer", color: T.textMuted, display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
                      <svg width="12" height="12" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M9.5 2.5l2 2-6.5 6.5H3v-2z" /></svg>
                    </button>
                  )}
                  {n.public && <span style={{ fontSize: 10, fontWeight: 700, color: col.primary, background: isDark ? col.primary + "22" : col.light, borderRadius: 20, padding: "2px 8px", flexShrink: 0 }}>Public{n.subject ? ` · ${n.subject}` : ""}</span>}
                </div>
                <div style={{ fontSize: 12, color: T.textMuted, marginTop: 4 }}>{n.updated}</div>
              </div>
            )}
            <div style={{ marginTop: 12, paddingTop: 12, borderTop: `1px solid ${T.border}`, display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
              {ready && ready.noteId === n.id ? (
                <>
                  <span style={{ fontSize: 12, color: T.textMuted, marginRight: 2 }}>Study as:</span>
                  {modes.map(m => (
                    <button key={m.id} onClick={() => study(ready.set, m.id)} title={m.desc} style={{ padding: "6px 14px", background: isDark ? col.primary + "22" : col.light, color: col.primary, border: "none", borderRadius: 10, cursor: "pointer", fontSize: 12, fontWeight: 600 }}>{m.label}</button>
                  ))}
                </>
              ) : (
                <>
                  <button onClick={() => openNote(n, false)} style={{ padding: "8px 16px", background: minimal ? (isDark ? "#e6e6e4" : "#191919") : col.primary, border: "none", color: minimal && isDark ? "#191919" : "#fff", borderRadius: minimal ? 6 : 10, cursor: "pointer", fontSize: 12, fontWeight: 600 }}>View</button>
                  <button onClick={() => makeCards((selectMode && selectedNoteIds.has(n.id) && selectedNoteIds.size > 1) ? [n, ...notes.filter(x => selectedNoteIds.has(x.id) && x.id !== n.id)] : n)} disabled={!!working} style={{ padding: "8px 16px", background: minimal ? "transparent" : (isDark ? "#16a34a22" : "#f0fdf4"), border: minimal ? `1px solid ${T.border}` : "none", color: minimal ? T.text : "#16a34a", borderRadius: minimal ? 6 : 10, cursor: working ? "default" : "pointer", fontSize: 12, fontWeight: 600, opacity: working && working !== n.id ? 0.5 : 1 }}>
                    {working === n.id ? <>Generating terms<Dots /></> : `Generate Terms${(selectMode && selectedNoteIds.has(n.id) && selectedNoteIds.size > 1) ? ` (${selectedNoteIds.size} notes)` : ""}`}
                  </button>
                </>
              )}
              <button onClick={() => setShareTarget(n)} style={{ marginLeft: "auto", padding: "6px 14px", background: minimal ? "transparent" : (isDark ? col.primary + "22" : col.light), border: minimal ? `1px solid ${T.border}` : "none", color: minimal ? T.text : col.primary, borderRadius: minimal ? 6 : 10, cursor: "pointer", fontSize: 12, fontWeight: 600 }}>Share</button>
              {/* Same per-item quick delete the Resource Bin and Sets already have — Notes
                  previously only offered deleting via Select mode, an extra couple of taps for
                  what's a one-click action everywhere else in the app. */}
              <button onClick={() => requestConfirm({
                title: `Delete "${n.title}"?`,
                message: "This can't be undone.",
                confirmLabel: "Delete",
                kind: "delete-note",
                onConfirm: () => {
                  if (soundOn) playSound("trash");
                  setNotes(prev => prev.filter(x => x.id !== n.id));
                  addNotification("Note deleted");
                },
              })} title="Delete" style={{ width: 28, height: 28, borderRadius: 8, background: "none", border: "none", cursor: "pointer", color: "#ef4444", display: "flex", alignItems: "center", justifyContent: "center" }}>
                <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M3 5h10M6.5 5V3.5h3V5M4.5 5l.5 8h6l.5-8" /></svg>
              </button>
            </div>
          </div>
          );
        };

        const folderNames = [...new Set([...(folders || []), ...notes.map(n => (n.folder || "").trim()).filter(Boolean)])].sort((a, b) => a.localeCompare(b));
        const unfiled = notes.filter(n => !(n.folder || "").trim());
        const isFolderOpen = (f) => expandedFolder === f;

        return (
          <div onPointerDown={startMarquee} style={{ display: "flex", flexDirection: "column", gap: minimal ? 10 : 12, position: "relative" }}>
            {folderNames.map(f => {
              const items = notes.filter(n => (n.folder || "").trim() === f);
              const open = isFolderOpen(f);
              const isRenaming = renamingFolder === f;
              return (
                <div key={f} className={minimal ? "" : "card"} style={{ border: minimal ? `1px solid ${dragOverFolder === f ? col.primary : T.border}` : "none", borderRadius: minimal ? 8 : 16, overflow: "hidden", outline: !minimal && dragOverFolder === f ? `2px solid ${col.primary}` : "none" }}>
                  <div
                    data-drop-folder={f}
                    style={{ display: "flex", alignItems: "center", gap: minimal ? 4 : 6, height: minimal ? 40 : "auto", padding: minimal ? "0 8px 0 14px" : "10px 12px 10px 16px", background: dragOverFolder === f ? (isDark ? col.primary + "14" : col.light) : "transparent" }}
                  >
                    <button onClick={() => !isRenaming && setExpandedFolder(o => o === f ? null : f)} style={{ flex: 1, minWidth: 0, display: "flex", alignItems: "center", gap: 8, height: minimal ? "100%" : "auto", padding: minimal ? 0 : "4px 0", background: "none", border: "none", cursor: isRenaming ? "default" : "pointer", textAlign: "left" }}>
                      {minimal ? (
                        <TablerIcon id="bin" size={14} color={folderColors[f] || T.textMuted} />
                      ) : (
                        <div style={{ width: 32, height: 32, borderRadius: 9, flexShrink: 0, display: "flex", alignItems: "center", justifyContent: "center", background: folderColors[f] ? folderColors[f] + "22" : col.light, color: folderColors[f] || col.primary }}>
                          <TablerIcon id="bin" size={16} color={folderColors[f] || col.primary} />
                        </div>
                      )}
                      {isRenaming ? (
                        <input
                          autoFocus value={folderRenameDraft} onChange={e => setFolderRenameDraft(e.target.value)}
                          onClick={e => e.stopPropagation()}
                          onKeyDown={e => { if (e.key === "Enter") commitRenameFolder(f); if (e.key === "Escape") setRenamingFolder(null); }}
                          onBlur={() => commitRenameFolder(f)}
                          style={{ flex: 1, minWidth: 0, fontSize: minimal ? 13 : 14, fontWeight: 700, color: T.text, background: T.inputBg, border: `1px solid ${col.primary}`, borderRadius: 6, padding: "3px 6px", outline: "none" }}
                        />
                      ) : (
                        <span style={{ fontSize: minimal ? 13 : 15, fontWeight: 600, color: T.text, flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{f}</span>
                      )}
                      {!isRenaming && <span style={{ fontSize: 12, color: T.textMuted, flexShrink: 0 }}>{items.length} note{items.length !== 1 ? "s" : ""}</span>}
                      {!isRenaming && <span style={{ fontSize: minimal ? 10 : 11, color: T.textMuted, flexShrink: 0 }}>{open ? "▲" : "▼"}</span>}
                    </button>
                    {!isRenaming && (
                      <button onClick={() => setColorPickerFolder(o => o === f ? null : f)} title="Folder color" style={{ width: minimal ? 14 : 16, height: minimal ? 14 : 16, borderRadius: "50%", background: folderColors[f] || "transparent", border: `1.5px solid ${folderColors[f] || T.textMuted}`, cursor: "pointer", flexShrink: 0, padding: 0 }} />
                    )}
                    {!isRenaming && (
                      <button onClick={() => startRenameFolder(f)} title="Rename folder" style={{ background: "none", border: "none", cursor: "pointer", color: T.textMuted, flexShrink: 0, padding: 4, display: "flex" }}>
                        <svg width="13" height="13" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M9.5 2.5l2 2-6.5 6.5H3v-2z" /></svg>
                      </button>
                    )}
                    {!isRenaming && (
                      <button onClick={() => deleteFolder(f)} title="Delete folder" style={{ background: "none", border: "none", cursor: "pointer", color: T.textMuted, fontSize: minimal ? 15 : 18, lineHeight: 1, flexShrink: 0, padding: "0 4px" }}>×</button>
                    )}
                  </div>
                  {colorPickerFolder === f && (
                    <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "0 14px 10px" }}>
                      {FOLDER_COLORS.map(c => (
                        <button key={c} onClick={() => { setFolderColor(f, folderColors[f] === c ? null : c); setColorPickerFolder(null); }} style={{ width: 18, height: 18, borderRadius: "50%", background: c, border: folderColors[f] === c ? "2px solid #1e293b" : "2px solid transparent", cursor: "pointer" }} />
                      ))}
                    </div>
                  )}
                  {/* Also a drop target — not just the title bar above — so dropping a dragged
                      note anywhere in the expanded box files it here, no need to hit the title. */}
                  {open && (
                    <div data-drop-folder={f} style={minimal
                      ? { borderTop: `1px solid ${T.border}`, background: dragOverFolder === f ? (isDark ? col.primary + "0c" : col.light) : "transparent" }
                      : { padding: "0 14px 14px", display: "flex", flexDirection: "column", gap: 12, background: dragOverFolder === f ? (isDark ? col.primary + "0c" : col.light) : "transparent" }}>
                      {items.map((n, i) => noteCard(n, i, minimal && i > 0))}
                    </div>
                  )}
                </div>
              );
            })}
            {(unfiled.length > 0 || draggedNoteId) && (
              <div
                data-drop-folder=""
                style={minimal
                  ? { border: `1px solid ${dragOverFolder === "" ? col.primary : T.border}`, borderRadius: 8, overflow: "hidden" }
                  : { display: "flex", flexDirection: "column", gap: 12, borderRadius: 16, outline: dragOverFolder === "" ? `2px dashed ${col.primary}` : "none", padding: dragOverFolder === "" ? 4 : 0 }}
              >
                {unfiled.length > 0 ? unfiled.map((n, i) => noteCard(n, i, minimal && i > 0)) : (
                  <div style={{ padding: minimal ? "10px 12px" : 16, textAlign: minimal ? "left" : "center", fontSize: 12, color: T.textMuted, background: minimal ? "transparent" : T.surface, borderRadius: minimal ? 0 : 16 }}>Drop here to unfile</div>
                )}
              </div>
            )}
            {notes.length === 0 && <EmptyState T={T} col={col} title="No notes yet" hint="Write one, or drop a photo of your paper notes above to transcribe them here." />}
          </div>
        );
      })()}
      <DragGhost ghostPos={noteGhostPos} label={noteDraggedLabel} col={col} T={T} />
      <MarqueeOverlay box={marqueeBox} col={col} isDark={isDark} />
      <input ref={cameraInputRef} type="file" accept="image/*" capture="environment" style={{ display: "none" }} onChange={e => { const f = e.target.files[0]; e.target.value = ""; if (f) setPendingFiles([f]); }} />
      <CameraCapture open={showCamera} col={col} isDark={isDark} T={T} onClose={() => setShowCamera(false)} onCapture={(file) => { setShowCamera(false); setPendingFiles([file]); }} />
      {renderShareMenu()}
    </div>
  );
}

// ============================================================
// PROGRESS PAGE
// ============================================================
// A plain SVG line chart of XP over time — one series, so no legend, but a hover crosshair +
// tooltip since a static line with no way to read an exact value at a point isn't much of a
// chart. `history` is xpHistory: [{date, xp}], already in date order (today's entry is kept
// live-updated, every earlier day frozen once it passes).
function XPTrendChart({ history, col, isDark, T }) {
  const [hoverIdx, setHoverIdx] = useState(null);
  if (history.length < 2) {
    return <div style={{ fontSize: 12, color: T.textMuted, textAlign: "center", padding: "28px 0" }}>Keep studying — your XP trend will show up here after a couple of days.</div>;
  }
  const w = 600, h = 160, padL = 4, padR = 4, padT = 14, padB = 22;
  const xs = history.map((_, i) => padL + (history.length === 1 ? 0 : (i / (history.length - 1)) * (w - padL - padR)));
  const minXp = Math.min(...history.map(p => p.xp));
  const maxXp = Math.max(...history.map(p => p.xp));
  const range = Math.max(1, maxXp - minXp);
  const ys = history.map(p => padT + (1 - (p.xp - minXp) / range) * (h - padT - padB));
  const linePath = xs.map((x, i) => `${i === 0 ? "M" : "L"} ${x} ${ys[i]}`).join(" ");
  const areaPath = `${linePath} L ${xs[xs.length - 1]} ${h - padB} L ${xs[0]} ${h - padB} Z`;
  const hover = hoverIdx != null ? history[hoverIdx] : null;

  const onMove = (e) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const relX = ((e.clientX - rect.left) / rect.width) * w;
    let best = 0, bestDist = Infinity;
    xs.forEach((x, i) => { const d = Math.abs(x - relX); if (d < bestDist) { bestDist = d; best = i; } });
    setHoverIdx(best);
  };
  const niceDate = (d) => new Date(d + "T00:00:00").toLocaleDateString("default", { month: "short", day: "numeric" });

  return (
    <div style={{ position: "relative" }}>
      <svg viewBox={`0 0 ${w} ${h}`} width="100%" height={h} onMouseMove={onMove} onMouseLeave={() => setHoverIdx(null)} style={{ display: "block", cursor: "crosshair", overflow: "visible" }}>
        <line x1={padL} y1={h - padB} x2={w - padR} y2={h - padB} stroke={T.border} strokeWidth="1" />
        <path d={areaPath} fill={col.primary} opacity={isDark ? 0.16 : 0.1} stroke="none" />
        <path d={linePath} fill="none" stroke={col.primary} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
        {hover && (
          <>
            <line x1={xs[hoverIdx]} y1={padT} x2={xs[hoverIdx]} y2={h - padB} stroke={T.textMuted} strokeWidth="1" strokeDasharray="3,3" />
            <circle cx={xs[hoverIdx]} cy={ys[hoverIdx]} r="4" fill={col.primary} stroke={T.surface} strokeWidth="2" />
          </>
        )}
        <text x={padL} y={h - 6} fontSize="10" fill={T.textMuted}>{niceDate(history[0].date)}</text>
        <text x={w - padR} y={h - 6} fontSize="10" fill={T.textMuted} textAnchor="end">{niceDate(history[history.length - 1].date)}</text>
      </svg>
      {hover && (
        <div style={{
          position: "absolute", left: `${(xs[hoverIdx] / w) * 100}%`, top: `${(ys[hoverIdx] / h) * 100}%`,
          transform: "translate(-50%, calc(-100% - 10px))", background: T.surface, border: `1px solid ${T.border}`,
          borderRadius: 8, padding: "5px 9px", fontSize: 11, color: T.text, whiteSpace: "nowrap", pointerEvents: "none", boxShadow: "var(--sh-sm)",
        }}>
          <div style={{ fontWeight: 700 }}>{hover.xp} XP</div>
          <div style={{ color: T.textMuted, fontSize: 10 }}>{niceDate(hover.date)}</div>
        </div>
      )}
    </div>
  );
}
// A horizontal bar chart for mastery-by-subject — one hue (magnitude across categories, not
// identity, so no per-bar color/legend is needed; the axis label already names each row).
function SubjectMasteryChart({ rows, col, T }) {
  const [hoverIdx, setHoverIdx] = useState(null);
  if (!rows.length) return null;
  const barH = 26, gap = 12, labelW = 108, w = 560, endW = 42;
  const chartW = w - labelW - endW;
  const h = rows.length * (barH + gap) - gap;
  return (
    <svg viewBox={`0 0 ${w} ${h}`} width="100%" height={h} style={{ display: "block", overflow: "visible" }}>
      {rows.map((r, i) => {
        const y = i * (barH + gap);
        const barW = Math.max(3, (r.pct / 100) * chartW);
        return (
          <g key={r.subj} onMouseEnter={() => setHoverIdx(i)} onMouseLeave={() => setHoverIdx(null)} style={{ cursor: "default" }}>
            <text x={0} y={y + barH / 2 + 4} fontSize="12" fontWeight="600" fill={T.text}>{r.subj.length > 13 ? r.subj.slice(0, 12) + "…" : r.subj}</text>
            <rect x={labelW} y={y} width={chartW} height={barH} rx={6} fill={T.border} opacity="0.4" />
            <rect x={labelW} y={y} width={barW} height={barH} rx={6} fill={col.primary} opacity={hoverIdx === i ? 1 : 0.85} />
            <text x={labelW + chartW + 8} y={y + barH / 2 + 4} fontSize="12" fontWeight="700" fill={T.text}>{r.pct}%</text>
          </g>
        );
      })}
    </svg>
  );
}
function ProgressPage({ sets, xp, xpHistory, level, xpInLevel, streak, lastActiveDate, earnedBadges, setActiveSet, setStudyMode, sendToTutor, navigate, col, isDark, T }) {
  const minimal = useContext(MinimalModeContext);
  const stats = [
    { label: "Level", value: level },
    { label: "Total XP", value: xp },
    { label: "Streak", value: `${streak}d` },
    { label: "Sets", value: sets.length },
    { label: "Badges", value: earnedBadges.length },
  ];

  const allCards = sets.flatMap(s => s.cards.map(c => ({ ...c, setTitle: s.title, subject: s.subject || "Other" })));
  const totalCards = allCards.length;
  const masteredCount = allCards.filter(c => (c.confidence || 0) >= 2).length;
  const masteryPct = totalCards ? Math.round((masteredCount / totalCards) * 100) : 0;
  const needsWork = allCards.filter(c => (c.confidence || 0) === 0).slice(0, 8);
  const improved = allCards.filter(c => (c.confidence || 0) >= 2).slice(-8).reverse();
  // Spaced-repetition due list — separate from "Needs Work" (which is about confidence, not
  // timing): a card can be confidently known and still due for its next scheduled review.
  const dueCards = allCards.filter(isCardDue);

  // Practice just the flagged cards as a one-off test set, or ask the tutor about one directly.
  const practiceNeedsWork = () => {
    const quick = { id: "needswork" + Date.now(), title: "Needs Work Practice", subject: "Mixed", folder: "", color: "#ef4444", cards: needsWork.map(c => ({ ...c })) };
    setActiveSet(quick); setStudyMode("test"); navigate("study");
  };
  const reviewDue = () => {
    const quick = { id: "review" + Date.now(), title: "Scheduled Review", subject: "Mixed", folder: "", color: col.primary, cards: dueCards.slice(0, 20).map(c => ({ ...c })) };
    setActiveSet(quick); setStudyMode("test"); navigate("study");
  };
  const askTutorAboutCard = (c) => sendToTutor(`Help me understand "${c.term}": ${c.def}`, "explain");
  const practiceOneCard = (c) => {
    const quick = { id: "onecard" + c.id, title: c.term, subject: c.subject || "Mixed", folder: "", color: "#ef4444", cards: [{ ...c }] };
    setActiveSet(quick); setStudyMode("flashcards"); navigate("study");
  };

  const bySubject = {};
  sets.forEach(s => {
    const subj = s.subject || "Other";
    if (!bySubject[subj]) bySubject[subj] = { total: 0, mastered: 0 };
    s.cards.forEach(c => { bySubject[subj].total++; if ((c.confidence || 0) >= 2) bySubject[subj].mastered++; });
  });
  const subjectRows = Object.entries(bySubject)
    .map(([subj, d]) => ({ subj, pct: d.total ? Math.round((d.mastered / d.total) * 100) : 0, total: d.total }))
    .sort((a, b) => b.total - a.total);

  const panel = { background: T.surface, borderRadius: 16, padding: 20, marginBottom: 16 };
  const barTrack = { background: isDark ? "#ffffff14" : "#eef2f7", borderRadius: 8, height: 8 };

  return (
    <div style={{ padding: 24, maxWidth: 760, margin: "0 auto" }}>
      <div className={minimal ? "display-face" : ""} style={{ fontWeight: 700, fontSize: minimal ? 28 : 20, marginBottom: 20, color: T.text }}>Progress</div>

      {minimal && (
        <div className="card" style={{ background: T.surface, borderRadius: 8, padding: 24, marginBottom: 16, textAlign: "center" }}>
          <div className="stat-num display-face" style={{ fontWeight: 700, fontSize: 44, color: T.text, lineHeight: 1 }}>{masteryPct}%</div>
          <div style={{ fontSize: 13, color: T.textMuted, marginTop: 6 }}>Mastery across {totalCards} card{totalCards === 1 ? "" : "s"}</div>
          <div style={{ ...barTrack, height: 6, marginTop: 14, maxWidth: 320, marginLeft: "auto", marginRight: "auto" }}>
            <div style={{ width: `${masteryPct}%`, background: col.primary, height: 6, borderRadius: 8, transition: "width 0.5s" }} />
          </div>
        </div>
      )}

      <div data-tour="progress" className={minimal ? "card" : "card card-md"} style={panel}>
        <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 8 }}>
          <div style={{ fontWeight: 700, color: T.text }}>Level {level}</div>
          <div style={{ fontSize: 13, color: T.textMuted }}>{xpInLevel}/100 XP</div>
        </div>
        <div style={{ ...barTrack, height: 10 }}>
          <div style={{ width: `${xpInLevel}%`, background: minimal ? col.primary : `linear-gradient(90deg, ${THEMES.sage.gold}, #E8C97A)`, height: 10, borderRadius: 8, transition: "width 0.5s" }} />
        </div>
        <div style={{ fontSize: 12, color: T.textMuted, marginTop: 6 }}>{100 - xpInLevel} XP to Level {level + 1}</div>
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(110px, 1fr))", gap: 12, marginBottom: 16 }}>
        {stats.map((s, i) => (
          <div key={i} className={minimal ? "rise" : "card rise"} style={minimal ? { border: `1px solid ${T.border}`, borderRadius: 8, padding: 16, textAlign: "center", animationDelay: `${i * 40}ms` } : { background: T.surface, borderRadius: 14, padding: 16, textAlign: "center", animationDelay: `${i * 40}ms` }}>
            <div className="stat-num" style={{ fontWeight: 700, fontSize: 20, color: minimal ? T.text : col.primary }}>{s.value}</div>
            <div style={{ fontSize: 11, color: T.textMuted, marginTop: 2 }}>{s.label}</div>
          </div>
        ))}
      </div>

      {/* Overall mastery */}
      <div className="card rise" style={panel}>
        <div style={{ display: "flex", alignItems: "baseline", gap: 10, marginBottom: 4 }}>
          <div style={{ fontWeight: 700, fontSize: 14, color: T.text }}>Overall Mastery</div>
          <div className="stat-num" style={{ fontWeight: 800, fontSize: 24, color: col.primary }}>{masteryPct}%</div>
        </div>
        <div style={{ fontSize: 12, color: T.textMuted, marginBottom: 10 }}>{masteredCount} of {totalCards} card{totalCards === 1 ? "" : "s"} mastered across all your sets</div>
        <div style={barTrack}>
          <div style={{ width: `${masteryPct}%`, background: col.primary, height: 8, borderRadius: 8, transition: "width 0.5s" }} />
        </div>
      </div>

      {/* Scheduled review — spaced repetition, distinct from "Needs Work": a well-known card
          can still be due for its next scheduled check-in. */}
      {totalCards > 0 && (
        <div className="card rise" style={panel}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
            <div>
              <div style={{ fontWeight: 700, fontSize: 14, color: T.text }}>Scheduled Review</div>
              <div style={{ fontSize: 12, color: T.textMuted, marginTop: 2 }}>
                {dueCards.length ? `${dueCards.length} card${dueCards.length === 1 ? "" : "s"} due for review today` : "Nothing due — you're caught up."}
              </div>
            </div>
            {dueCards.length > 0 && <Btn col={col} onClick={reviewDue} style={{ flexShrink: 0 }}>Review now</Btn>}
          </div>
        </div>
      )}

      {/* XP over time */}
      <div className="card rise" style={panel}>
        <div style={{ fontWeight: 700, fontSize: 14, color: T.text, marginBottom: 4 }}>XP Over Time</div>
        <XPTrendChart history={xpHistory} col={col} isDark={isDark} T={T} />
      </div>

      {/* Mastery by subject */}
      <div className="card rise" style={panel}>
        <div style={{ fontWeight: 700, fontSize: 14, color: T.text, marginBottom: 14 }}>Mastery by Subject</div>
        {subjectRows.length ? <SubjectMasteryChart rows={subjectRows} col={col} T={T} /> : <div style={{ fontSize: 12, color: T.textMuted }}>Add a study set to see your mastery breakdown.</div>}
      </div>

      {/* What to work on vs. what's improved */}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))", gap: 16 }}>
        <div className="card rise" style={{ ...panel, marginBottom: 0 }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 10, gap: 8 }}>
            <div style={{ fontWeight: 700, fontSize: 14, color: "#ef4444" }}>Needs Work</div>
            {needsWork.length > 0 && (
              <button onClick={practiceNeedsWork} style={{ padding: "5px 10px", background: "#ef444414", color: "#ef4444", border: "none", borderRadius: 20, cursor: "pointer", fontSize: 11, fontWeight: 700, flexShrink: 0 }}>Practice these</button>
            )}
          </div>
          {needsWork.length ? (
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              {needsWork.map(c => (
                <div key={c.id} onClick={() => practiceOneCard(c)} title="Click to practice this card" className="lift" style={{ display: "flex", alignItems: "center", gap: 8, padding: "8px 10px", background: isDark ? "#ef444414" : "#fef2f2", borderRadius: 10, cursor: "pointer" }}>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: 13, fontWeight: 600, color: T.text }}><MathText>{c.term}</MathText></div>
                    <div style={{ fontSize: 11, color: T.textMuted, marginTop: 1 }}>{c.setTitle}</div>
                  </div>
                  <button onClick={(e) => { e.stopPropagation(); askTutorAboutCard(c); }} title="Ask Tutor about this" style={{ width: 28, height: 28, borderRadius: "50%", background: isDark ? "#ffffff14" : "#ffffff", border: `1px solid ${T.border}`, cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0, color: "#ef4444" }}>
                    <svg width="14" height="14" viewBox="0 0 18 19" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><circle cx="9" cy="6" r="4" /><path d="M2 17c0-3.3 3.1-6 7-6s7 2.7 7 6" /></svg>
                  </button>
                </div>
              ))}
            </div>
          ) : <div style={{ fontSize: 12, color: T.textMuted }}>Nothing flagged — nice work! Cards you mark &quot;Didn&apos;t know&quot; while studying show up here.</div>}
        </div>
        <div className="card rise" style={{ ...panel, marginBottom: 0 }}>
          <div style={{ fontWeight: 700, fontSize: 14, color: "#16a34a", marginBottom: 10 }}>Improved / Mastered</div>
          {improved.length ? (
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              {improved.map(c => (
                <div key={c.id} style={{ padding: "8px 10px", background: isDark ? "#16a34a14" : "#f0fdf4", borderRadius: 10 }}>
                  <div style={{ fontSize: 13, fontWeight: 600, color: T.text }}>{c.term}</div>
                  <div style={{ fontSize: 11, color: T.textMuted, marginTop: 1 }}>{c.setTitle}</div>
                </div>
              ))}
            </div>
          ) : <div style={{ fontSize: 12, color: T.textMuted }}>Study a set and mark cards &quot;Got it&quot; to build this list.</div>}
        </div>
      </div>
    </div>
  );
}

// ============================================================
// BADGES PAGE
// ============================================================
// Tier chains: earning one badge in a chain reveals the next, harder one as the active goal.
const BADGE_TIER_CHAINS = [
  ["b2", "b12", "b39", "b14", "b29"], // streak length: Scholar -> Unstoppable -> Centennial -> Eternal Flame -> Iron Will
  ["b5", "b15", "b30"],         // sets built: Collector -> The Architect -> Set Machine
  ["b26", "b31", "b38"],        // total XP: Centurion -> 10K Club -> 50K Club
  ["b20", "b32", "b40"],         // bin files: Bin Diver -> Archivist -> Vault Keeper
  ["b34", "b41"],                // notes written: Wordsmith -> Novelist
  ["b7", "b37"],                 // level: Legend -> Century
  ["b27", "b42"],                // perfect tests: Flawless -> Perfect Season
  ["b43", "b13", "b35"],          // mastery breadth: Dual Mastery -> Polymath -> Perfect Storm
];
function nextTierFor(badgeId, earnedBadges) {
  for (const chain of BADGE_TIER_CHAINS) {
    const idx = chain.indexOf(badgeId);
    if (idx === -1 || idx === chain.length - 1) continue;
    const next = chain[idx + 1];
    if (earnedBadges.includes(badgeId) && !earnedBadges.includes(next)) return next;
  }
  return null;
}

// Click an earned badge to flip it over and see when you earned it.
function BadgeCard({ b, earned, earnedDate, hidden, rc, col, T, i, nextTierBadge }) {
  const minimal = useContext(MinimalModeContext);
  const [flipped, setFlipped] = useState(false);
  const canFlip = earned && !hidden;
  // Same 600ms flip transition as flashcards (.flip-card below) — without this guard, spam-tapping
  // a badge reverses the rotation mid-flight on every extra click, which is the "glitch."
  const flipLock = useRef(false);
  const toggleFlip = () => {
    if (!canFlip || flipLock.current) return;
    flipLock.current = true;
    setFlipped(f => !f);
    setTimeout(() => { flipLock.current = false; }, 600);
  };

  if (minimal) {
    // Single-accent system: unlocked badges get the app's one accent color, locked
    // badges are grayscale outlines at reduced opacity — no rainbow rarity tiers.
    return (
      <div className="flip-scene rise" style={{ animationDelay: `${i * 30}ms` }}>
        <div
          className={`flip-card${flipped ? " is-flipped" : ""}`}
          onClick={toggleFlip}
          style={{ minHeight: 160, cursor: canFlip ? "pointer" : "default" }}
        >
          <div className="flip-face" style={{
            background: T.surface, border: `1px solid ${T.border}`, borderRadius: 8,
            padding: 16, textAlign: "center", opacity: earned ? 1 : 0.45,
          }}>
            <div>
              <div style={{
                width: 44, height: 44, borderRadius: "50%", margin: "0 auto 10px",
                display: "flex", alignItems: "center", justifyContent: "center",
                background: earned ? col.light : "transparent",
                border: earned ? "none" : `1.5px solid ${T.textMuted}`,
                color: earned ? col.primary : T.textMuted,
              }}>
                <BadgeIcon id={hidden ? "mystery" : b.id} color="currentColor" size={22} />
              </div>
              <div style={{ fontWeight: 600, fontSize: 12, color: T.text }}>{hidden ? "???" : b.name}</div>
              <div style={{ fontSize: 10, color: T.textMuted, marginTop: 2, lineHeight: 1.3 }}>{hidden ? "Hidden — unlock to reveal" : b.desc}</div>
              <div style={{ marginTop: 8, display: "flex", alignItems: "center", justifyContent: "center", gap: 5 }}>
                <span style={{ width: 5, height: 5, borderRadius: "50%", background: earned ? col.primary : T.textMuted }} />
                <span style={{ fontSize: 10, color: T.textMuted }}>{hidden ? "+??? XP" : `+${b.xp} XP`}</span>
              </div>
              {canFlip && <div style={{ marginTop: 4, fontSize: 10, color: col.primary, fontWeight: 600 }}>Earned — tap to flip</div>}
            </div>
          </div>
          {canFlip && (
            <div className="flip-face flip-back" style={{ background: T.surface, border: `1px solid ${T.border}`, borderRadius: 8, padding: 16, textAlign: "center" }}>
              <div>
                <div style={{ width: 40, height: 40, borderRadius: "50%", margin: "0 auto 10px", display: "flex", alignItems: "center", justifyContent: "center", background: col.light, color: col.primary }}>
                  <BadgeIcon id={b.id} color="currentColor" size={20} />
                </div>
                <div style={{ fontWeight: 600, fontSize: 12, color: T.text }}>{b.name}</div>
                <div style={{ fontSize: 11, color: T.textMuted, marginTop: 6 }}>Earned on</div>
                <div className="stat-num" style={{ fontWeight: 700, fontSize: 13, color: T.text, marginTop: 2 }}>{earnedDate || "—"}</div>
                {nextTierBadge && (
                  <div style={{ marginTop: 10, fontSize: 10, color: T.textMuted, lineHeight: 1.4 }}>
                    Next tier: <strong style={{ color: T.text }}>{nextTierBadge.name}</strong> — {nextTierBadge.desc}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="flip-scene rise" style={{ animationDelay: `${i * 30}ms` }}>
      <div
        className={`flip-card${flipped ? " is-flipped" : ""}`}
        onClick={toggleFlip}
        style={{ minHeight: 172, cursor: canFlip ? "pointer" : "default" }}
      >
        <div className={`flip-face card${earned ? " lift" : ""}`} style={{
          background: earned ? T.surface : T.surface2,
          borderRadius: 16, padding: 18, textAlign: "center", opacity: earned ? 1 : 0.6,
          boxShadow: earned ? `0 8px 22px ${rc}33` : "var(--sh-sm)",
        }}>
          <div>
            <div style={{
              width: 50, height: 50, borderRadius: "50%", margin: "0 auto 10px",
              display: "flex", alignItems: "center", justifyContent: "center",
              background: earned ? `linear-gradient(135deg, ${rc}33, ${rc}14)` : (hidden ? rc + "14" : T.surface2),
              boxShadow: earned && (b.rarity === "legendary" || b.rarity === "epic" || b.rarity === "mythical") ? `0 0 0 4px ${rc}22` : "none",
              color: earned ? rc : (hidden ? rc : T.textMuted),
            }}>
              <BadgeIcon id={hidden ? "mystery" : b.id} color="currentColor" size={24} />
            </div>
            <div style={{ fontWeight: 700, fontSize: 12, color: T.text }}>{hidden ? "???" : b.name}</div>
            <div style={{ fontSize: 10, color: T.textMuted, marginTop: 2, lineHeight: 1.3 }}>{hidden ? "Hidden — unlock to reveal" : b.desc}</div>
            <div style={{ marginTop: 6, fontSize: 10, fontWeight: 700, color: rc, textTransform: "uppercase", letterSpacing: "0.04em" }}>{b.rarity}</div>
            <div style={{ fontSize: 10, color: col.primary }}>{hidden ? "+??? XP" : `+${b.xp} XP`}</div>
            {canFlip && <div style={{ marginTop: 3, fontSize: 10, color: "#16a34a", fontWeight: 700 }}>Earned — tap to flip</div>}
            {earned && !canFlip && <div style={{ marginTop: 3, fontSize: 10, color: "#16a34a", fontWeight: 700 }}>Earned</div>}
          </div>
        </div>
        {canFlip && (
          <div className="flip-face flip-back card" style={{
            background: `linear-gradient(135deg, ${rc}22, ${rc}0d)`, borderRadius: 16, padding: 18, textAlign: "center",
          }}>
            <div>
              <div style={{ width: 44, height: 44, borderRadius: "50%", margin: "0 auto 10px", display: "flex", alignItems: "center", justifyContent: "center", background: rc + "22", color: rc }}>
                <BadgeIcon id={b.id} color="currentColor" size={22} />
              </div>
              <div style={{ fontWeight: 700, fontSize: 12, color: T.text }}>{b.name}</div>
              <div style={{ fontSize: 11, color: T.textMuted, marginTop: 6 }}>Earned on</div>
              <div className="stat-num" style={{ fontWeight: 700, fontSize: 13, color: rc, marginTop: 2 }}>{earnedDate || "—"}</div>
              {nextTierBadge && (
                <div style={{ marginTop: 10, fontSize: 10, color: T.textMuted, lineHeight: 1.4 }}>
                  Next tier: <strong style={{ color: T.text }}>{nextTierBadge.name}</strong> — {nextTierBadge.desc}
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function BadgesPage({ earnedBadges, badgeEarnedDates, col, isDark, T }) {
  const minimal = useContext(MinimalModeContext);
  const [open, setOpen] = useState({});
  const rarityColor = RARITY_COLORS;
  const tiers = [
    { id: "common", label: "Common" },
    { id: "rare", label: "Rare" },
    { id: "epic", label: "Epic" },
    { id: "legendary", label: "Legendary" },
    { id: "mythical", label: "Mythical" },
  ];

  return (
    <div style={{ padding: 24, maxWidth: 720, margin: "0 auto", userSelect: "none", WebkitUserSelect: "none" }}>
      <div className={minimal ? "display-face" : ""} style={{ fontWeight: 700, fontSize: minimal ? 28 : 20, marginBottom: 4, color: T.text }}>Badges</div>
      <div style={{ fontSize: 13, color: T.textMuted, marginBottom: 20 }}>{earnedBadges.length}/{BADGES.length} unlocked — tap an earned badge to flip it and see when you got it.</div>

      <div data-tour="badges">
      {tiers.map(tier => {
        const list = BADGES.filter(b => b.rarity === tier.id);
        if (!list.length) return null;
        const rc = minimal ? col.primary : rarityColor[tier.id];
        const unlocked = list.filter(b => earnedBadges.includes(b.id));
        const locked = list.filter(b => !earnedBadges.includes(b.id));
        const isOpen = !!open[tier.id];
        const shown = isOpen ? [...unlocked, ...locked] : unlocked; // preview = your unlocked ones first
        return (
          <div key={tier.id} style={{ marginBottom: 24 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 12 }}>
              <span style={{ width: 12, height: 12, borderRadius: 4, background: rc, boxShadow: `0 0 0 3px ${rc}22` }} />
              <span style={{ fontWeight: 800, fontSize: 15, color: T.text }}>{tier.label}</span>
              <span style={{ fontSize: 12, color: T.textMuted }}>{unlocked.length}/{list.length}</span>
              {locked.length > 0 && (
                <button onClick={() => setOpen(o => ({ ...o, [tier.id]: !o[tier.id] }))} style={{ marginLeft: "auto", padding: "5px 12px", borderRadius: 20, border: "none", cursor: "pointer", fontSize: 11, fontWeight: 700, background: isOpen ? rc : (isDark ? rc + "22" : rc + "14"), color: isOpen ? "#fff" : rc }}>
                  {isOpen ? "Show fewer" : `Show all (${locked.length} locked)`}
                </button>
              )}
            </div>
            {shown.length === 0 ? (
              <div style={{ background: T.surface2, borderRadius: 14, padding: "18px", fontSize: 12, color: T.textMuted, textAlign: "center" }}>
                None unlocked yet{locked.length > 0 ? " — tap “Show all” to see what’s here." : "."}
              </div>
            ) : (
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(140px, 1fr))", gap: 12 }}>
                {shown.map((b, i) => {
                  const earned = earnedBadges.includes(b.id);
                  const hidden = b.rarity === "mythical" && !earned;
                  const nextId = nextTierFor(b.id, earnedBadges);
                  const nextTierBadge = nextId ? BADGES.find(nb => nb.id === nextId) : null;
                  return (
                    <BadgeCard key={b.id} b={b} earned={earned} earnedDate={badgeEarnedDates?.[b.id]} hidden={hidden} rc={rc} col={col} T={T} i={i} nextTierBadge={nextTierBadge} />
                  );
                })}
              </div>
            )}
          </div>
        );
      })}
      </div>
    </div>
  );
}

// ============================================================
// FIRST-RUN TOUR
// ============================================================
// A guided walkthrough shown once, right after someone creates their account. Each step
// names a page and the one thing on it worth pointing at (never the page title); the tour
// jumps the app to that page itself so the student doesn't have to click around. A step can
// carry action:"sampleEvent" to seed a demo calendar entry when it opens. Pages are trimmed
// to the essentials — Home, Calendar, Tutor, Bin, Sets, Notes, Explore (no Badges/Progress).
const TOUR_STEPS = [
  { page: "home", target: "streak", title: "This is your streak",
    body: "Study any day and your streak grows. Keep it alive for bonus XP, Streak Freezes to cover a missed day, and some of the rarest badges in the app." },
  { page: "home", target: "activities", title: "Jump straight into anything",
    body: "These shortcuts drop you straight into flashcards, the Tutor, your calendar, and the resource bin. Home is always one click from whatever you need." },
  { page: "calendar", target: "calendar", action: "sampleEvent", title: "Never get surprised by a test",
    body: "We've dropped a sample test on tomorrow so you can see it — open that day to edit or delete it. Add your real tests here and F-Minus counts down to each one and tells the Tutor what's coming." },
  { page: "tutor", target: "tutor", title: "Ask Tutor anything",
    body: "Type a question, paste a confusing paragraph, or attach a PDF or photo of a worksheet right here. Tutor explains it in plain language, builds you flashcards, and knows what's on your calendar." },
  { page: "bin", target: "bin", title: "Your resource bin",
    body: "Drag in PDFs, PowerPoint, Word docs, or a photo of your notes. F-Minus reads them, and you can turn any file straight into a study set or ask Tutor about it." },
  { page: "library", target: "library", title: "Study any way you like",
    body: "All your sets live here. Switch between Flashcards, Tests, Match, and Learn right here — the same set, four ways to drill it. Pick whichever helps it stick." },
  { page: "notes", target: "notes", title: "Notes that do more",
    body: "Hit + New Note to write your own, or drop a photo of paper notes here to transcribe them — then turn any note into flashcards in one click." },
  { page: "explore", target: "explore", title: "Find ready-made sets",
    body: "Search a topic here, or scroll the pre-made subject folders below to grab a set for your class — no need to build everything from scratch. That's the tour — go make something to study!" },
];

function TourOverlay({ index, onNext, onBack, onFinish, col, isDark, T }) {
  const step = TOUR_STEPS[index];
  const selector = `[data-tour="${step.target}"]`;
  const [rect, setRect] = useState(null);

  // Re-measure on a slow interval instead of once: the target has to mount, images and
  // fonts can reflow it, and the user can resize mid-step. Cheap enough at one rect per tick.
  // We deliberately DON'T clear the old rect when the step changes — keeping the last known
  // box lets the spotlight glide to the new target instead of flashing to screen-center.
  useEffect(() => {
    let scrolled = false;
    const measure = () => {
      const el = document.querySelector(selector);
      if (!el) return; // keep the previous rect until the new target actually exists
      const r = el.getBoundingClientRect();
      if (!r.width && !r.height) return;
      if (!scrolled && (r.top < 70 || r.bottom > window.innerHeight - 70)) {
        scrolled = true;
        el.scrollIntoView({ block: "center", behavior: "smooth" });
      }
      setRect({ top: r.top, left: r.left, width: r.width, height: r.height });
    };
    measure();
    const id = setInterval(measure, 120);
    window.addEventListener("resize", measure);
    return () => { clearInterval(id); window.removeEventListener("resize", measure); };
  }, [selector]);

  const PAD = 8;
  const hole = rect && {
    top: rect.top - PAD, left: rect.left - PAD,
    width: rect.width + PAD * 2, height: rect.height + PAD * 2,
  };

  // Card sits under the highlight when there's room, above it otherwise, centered until we
  // first find the anchor (only happens for a split second before the target mounts).
  const CARD_W = 330, CARD_EST_H = 220, GAP = 14;
  let cardStyle;
  if (hole) {
    const below = hole.top + hole.height + GAP;
    const fitsBelow = below + CARD_EST_H < window.innerHeight - 12;
    const top = fitsBelow ? below : Math.max(12, hole.top - GAP - CARD_EST_H);
    const left = Math.min(Math.max(12, hole.left + hole.width / 2 - CARD_W / 2), window.innerWidth - CARD_W - 12);
    cardStyle = { top, left };
  } else {
    cardStyle = { top: window.innerHeight / 2 - CARD_EST_H / 2, left: window.innerWidth / 2 - CARD_W / 2 };
  }

  const last = index === TOUR_STEPS.length - 1;
  return (
    <div style={{ position: "fixed", inset: 0, zIndex: 900 }}>
      {/* Full-screen blocker keeps the app underneath inert — the tour drives the pages itself. */}
      <div style={{ position: "absolute", inset: 0, background: hole ? "transparent" : "rgba(0,0,0,0.6)" }} />
      {hole && (
        <div style={{
          position: "absolute", ...hole, borderRadius: 14, pointerEvents: "none",
          boxShadow: `0 0 0 9999px rgba(0,0,0,0.62), 0 0 0 3px ${col.primary}`,
          transition: "top 0.25s ease, left 0.25s ease, width 0.25s ease, height 0.25s ease",
        }} />
      )}
      <div style={{
        position: "absolute", ...cardStyle, width: CARD_W,
        background: isDark ? "#1e2530" : "#fff", color: isDark ? "#e2e8f0" : "#333",
        borderRadius: 14, padding: 20, boxShadow: "0 20px 50px rgba(0,0,0,0.35)",
        transition: "top 0.25s ease, left 0.25s ease",
      }}>
        <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: "0.08em", textTransform: "uppercase", color: col.primary, marginBottom: 6 }}>
          Step {index + 1} of {TOUR_STEPS.length}
        </div>
        <div style={{ fontWeight: 800, fontSize: 17, marginBottom: 8 }}>{step.title}</div>
        <div style={{ fontSize: 13, lineHeight: 1.6, opacity: 0.85 }}>{step.body}</div>
        <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 18 }}>
          <button onClick={onFinish} style={{ background: "none", border: "none", cursor: "pointer", fontSize: 12, color: isDark ? "#94a3b8" : "#6B655C", padding: 0 }}>Skip tour</button>
          <div style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: 8 }}>
            {index > 0 && (
              <button onClick={onBack} style={{ padding: "8px 14px", borderRadius: 9, border: `1px solid ${isDark ? "#ffffff2b" : "#e2e8f0"}`, background: "transparent", color: "inherit", cursor: "pointer", fontSize: 13, fontWeight: 600 }}>Back</button>
            )}
            <button onClick={last ? onFinish : onNext} style={{ padding: "8px 18px", borderRadius: 9, border: "none", background: col.primary, color: "#fff", cursor: "pointer", fontSize: 13, fontWeight: 700 }}>
              {last ? "Finish" : "Next"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

// The welcome gate shown before the tour actually starts — a friendly opt-in so the tour
// never ambushes someone who'd rather just dive in.
function TourIntro({ onYes, onNo, col, isDark }) {
  return (
    <div style={{ position: "fixed", inset: 0, zIndex: 950, background: "rgba(0,0,0,0.62)", display: "flex", alignItems: "center", justifyContent: "center", padding: 20 }}>
      <div style={{
        width: "100%", maxWidth: 420, textAlign: "center",
        background: isDark ? "#1e2530" : "#fff", color: isDark ? "#e2e8f0" : "#333",
        borderRadius: 20, padding: "34px 28px", boxShadow: "0 24px 60px rgba(0,0,0,0.4)",
        animation: "rise 0.3s cubic-bezier(.22,.61,.36,1) both",
      }}>
        <div style={{ width: 56, height: 56, borderRadius: 14, background: col.primary, color: "#fff", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 30, fontWeight: 800, margin: "0 auto 14px" }}>F</div>
        <div style={{ fontWeight: 800, fontSize: 22, marginBottom: 10 }}>Welcome to F-Minus AI</div>
        <div style={{ fontSize: 14, lineHeight: 1.6, opacity: 0.85, marginBottom: 24 }}>
          Would you like a quick tour to familiarize you with our options?
        </div>
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <button onClick={onYes} style={{ padding: "13px 18px", borderRadius: 12, border: "none", background: col.primary, color: "#fff", cursor: "pointer", fontSize: 15, fontWeight: 700 }}>
            Yes, show me around <span style={{ opacity: 0.8, fontWeight: 600 }}>(recommended)</span>
          </button>
          <button onClick={onNo} style={{ padding: "12px 18px", borderRadius: 12, border: `1px solid ${isDark ? "#ffffff2b" : "#e2e8f0"}`, background: "transparent", color: "inherit", cursor: "pointer", fontSize: 14, fontWeight: 600 }}>
            No, skip the tour
          </button>
        </div>
      </div>
    </div>
  );
}

// ============================================================
// SETTINGS PAGE
// ============================================================
function SettingsPage({ theme, setTheme, bgKey, setBgKey, soundOn, setSoundOn, latexMath, setLatexMath, minimalMode, setMinimalMode, language, setLanguage, avatar, setAvatar, userName, setUserName, account, onSignOut, col, isDark, T, level, xp, xpInLevel, addNotification, earnBadge, tr, trackEvent }) {
  const languages = ["English", "Español", "Français", "Deutsch", "Português", "Italiano", "中文", "日本語", "한국어", "العربية", "हिन्दी", "Русский"];
  const panel = { background: T.surface, borderRadius: 16, padding: 26, marginBottom: 16 };
  const avObj = AVATARS.find(a => a.id === avatar) || AVATARS[0];
  // Two tabs keep settings on one screen instead of one long scroll.
  const [tab, setTab] = useState("account");
  const TABS = [
    { id: "account", label: "Account Details" },
    { id: "thematics", label: "Thematics" },
  ];
  return (
    <div style={{ padding: 24, maxWidth: 860, margin: "0 auto" }}>
      <div className={minimalMode ? "display-face" : ""} style={{ fontWeight: 700, fontSize: minimalMode ? 30 : 24, marginBottom: 20, color: T.text }}>{tr("Settings")}</div>

      <div style={{ display: "flex", gap: 8, borderBottom: `1px solid ${T.border}`, marginBottom: 22 }}>
        {TABS.map(t => (
          <button key={t.id} onClick={() => setTab(t.id)} style={{
            padding: "13px 26px", background: "transparent", border: "none", cursor: "pointer",
            fontSize: 16, fontWeight: tab === t.id ? 700 : 500, whiteSpace: "nowrap",
            color: tab === t.id ? (minimalMode ? T.text : col.primary) : T.textMuted,
            borderBottom: `2.5px solid ${tab === t.id ? (minimalMode ? T.text : col.primary) : "transparent"}`,
            marginBottom: -1, transition: "color 0.15s, border-color 0.15s",
          }}>{t.label}</button>
        ))}
      </div>

      {tab === "account" && <>
      {account && (
        <div className="card rise" style={panel}>
          <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 12, color: T.text }}>Account</div>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
            <div style={{ minWidth: 0 }}>
              <div style={{ fontWeight: 700, color: T.text, fontSize: 14 }}>{account.name}</div>
              <div style={{ fontSize: 12, color: T.textMuted, overflow: "hidden", textOverflow: "ellipsis" }}>{account.email}</div>
            </div>
            <button onClick={onSignOut} style={{ padding: "8px 16px", background: isDark ? "#ef444422" : "#fef2f2", color: "#ef4444", border: "none", borderRadius: 10, cursor: "pointer", fontSize: 13, fontWeight: 700 }}>Sign out</button>
          </div>
          <div style={{ fontSize: 11, color: T.textMuted, marginTop: 10, lineHeight: 1.5 }}>Your sets, XP, badges, notes, and settings are saved to this account on this device. Signing out keeps your progress for next time.</div>
        </div>
      )}

      <div className="card rise" style={panel}>
        <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 8, color: T.text }}>Time Zone</div>
        <div style={{ fontSize: 14, fontWeight: 600, color: T.text }}>{Intl.DateTimeFormat().resolvedOptions().timeZone}</div>
        <div style={{ fontSize: 11, color: T.textMuted, marginTop: 8, lineHeight: 1.5 }}>Detected automatically from this device — every date on your Calendar (&quot;today,&quot; due dates, &quot;in 3 days&quot;) is worked out for this time zone, so there&apos;s nothing to pick here. If this ever looks wrong, it&apos;s because your device&apos;s own clock/region is set to somewhere else — fixing that fixes it here too.</div>
      </div>

      <div className="card rise" style={panel}>
        <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 12, color: T.text }}>Profile</div>
        <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
          <div style={{ width: 60, height: 60, borderRadius: "50%", background: "#fff", border: `3px solid ${avObj.color}`, display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0, boxShadow: "var(--sh-md)", overflow: "hidden", transition: "border-color 0.25s ease" }}>
            <AvatarGlyph id={avObj.id} size={46} color="#15212e" />
          </div>
          <div style={{ flex: 1, minWidth: 0 }}>
            <input
              value={userName}
              onChange={e => setUserName(e.target.value.slice(0, 24))}
              placeholder="Your name"
              style={{
                fontWeight: 700, color: T.text, background: "transparent",
                border: "none", borderBottom: `1.5px solid ${T.border}`, outline: "none",
                fontSize: 15, padding: "2px 0", width: "100%", maxWidth: 220, fontFamily: "inherit",
              }}
            />
            <div style={{ fontSize: 12, color: T.textMuted, marginTop: 4 }}>Level {level} — {xp} XP total</div>
            <div style={{ marginTop: 5, background: isDark ? "#ffffff14" : "#eef2f7", borderRadius: 4, height: 4, width: 120 }}>
              <div style={{ width: `${xpInLevel}%`, background: col.primary, height: 4, borderRadius: 4 }} />
            </div>
          </div>
        </div>
        <div style={{ marginTop: 16, fontSize: 12, fontWeight: 600, color: T.textMuted, marginBottom: 8 }}>Choose your character</div>
        <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
          {AVATARS.map(a => (
            <button key={a.id} onClick={() => { setAvatar(a.id); earnBadge("b19"); }} title={a.id} style={{
              width: 50, height: 50, borderRadius: "50%", background: "#fff", cursor: "pointer", padding: 0, overflow: "hidden",
              display: "flex", alignItems: "center", justifyContent: "center",
              border: `${avatar === a.id ? 3 : 2}px solid ${a.color}`,
              boxShadow: avatar === a.id ? `0 0 0 3px ${a.color}55, var(--sh-md)` : "var(--sh-sm)",
              transform: avatar === a.id ? "translateY(-2px)" : "none", transition: "all 0.18s ease",
            }}>
              <AvatarGlyph id={a.id} size={38} color="#15212e" />
            </button>
          ))}
        </div>
      </div>
      </>}

      {tab === "account" && (
      <div className="card rise" style={panel}>
        <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 12, color: T.text }}>Language</div>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          {languages.map(lang => (
            <button key={lang} onClick={() => { setLanguage(lang); addNotification(`Language set to ${lang}`); if (lang !== "English") earnBadge("b23"); }} style={{
              padding: "8px 14px", borderRadius: 10, cursor: "pointer", fontSize: 13, fontWeight: 600,
              border: "none",
              background: language === lang ? col.primary : (isDark ? col.primary + "1f" : T.surface2),
              color: language === lang ? "#fff" : T.text,
              boxShadow: language === lang ? "var(--sh-sm)" : "none",
            }}>{lang}</button>
          ))}
        </div>
        <div style={{ marginTop: 12, display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
          <Btn col={col} onClick={() => window.location.reload()} style={{ display: "flex", alignItems: "center", gap: 7 }}>
            <svg width="15" height="15" fill="none" stroke="#fff" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M13.5 7a5.5 5.5 0 1 0 .4 4"/><path d="M13.5 2.5V7H9"/></svg>
            Reload app
          </Btn>
          <span style={{ fontSize: 11, color: T.textMuted }}>Current: <strong style={{ color: T.text }}>{language}</strong></span>
        </div>
        <div style={{ marginTop: 8, fontSize: 11, color: T.textMuted, lineHeight: 1.5 }}>
          Navigation and titles switch instantly. Your choice is saved, so reload anytime to refresh the whole app.
        </div>
      </div>
      )}

      {tab === "thematics" && <>
      <div className="card rise" style={panel}>
        <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 12, color: T.text }}>Color Theme</div>
        <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
          {Object.entries(THEMES).map(([name, t]) => (
            <button key={name} onClick={() => { setTheme(name); trackEvent("theme_changed", { theme: name }); }} title={name} style={{ width: 36, height: 36, borderRadius: "50%", background: t.primary, cursor: "pointer", border: theme === name ? "3px solid #fff" : "2px solid transparent", boxShadow: theme === name ? `0 0 0 3px ${t.primary}, var(--sh-md)` : "var(--sh-sm)", transition: "all 0.15s" }} />
          ))}
        </div>
      </div>

      <div className="card rise" style={panel}>
        <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 12, color: T.text }}>Background Color</div>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          {Object.entries(BG_OPTIONS).map(([key, opt]) => (
            <button key={key} onClick={() => setBgKey(key)} title={opt.label} style={{ width: 36, height: 36, borderRadius: 10, background: opt.hex, cursor: "pointer", border: bgKey === key ? `3px solid ${col.primary}` : `1px solid ${opt.dark ? "#ffffff33" : "#e2e8f0"}`, boxShadow: "var(--sh-sm)", transition: "border 0.15s", position: "relative" }}>
              {opt.dark && <div style={{ position: "absolute", bottom: 2, right: 2, width: 8, height: 8, borderRadius: "50%", background: "#fff", opacity: 0.4 }} />}
            </button>
          ))}
        </div>
        <div style={{ marginTop: 8, fontSize: 11, color: T.textMuted }}>Hover over a color to see its name. Dark backgrounds are marked with a dot.</div>
      </div>
      </>}

      {tab === "thematics" && <>
      <div className="card rise" style={panel}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <div>
            <div style={{ fontWeight: 700, fontSize: 14, color: T.text }}>Minimal Mode</div>
            <div style={{ fontSize: 12, color: T.textMuted, maxWidth: 380 }}>A flatter, quieter look — hairline borders instead of shadows, list rows instead of cards, one accent color. Fully reversible, flip it off anytime.</div>
          </div>
          <button onClick={() => setMinimalMode(!minimalMode)} style={{ width: 48, height: 26, borderRadius: 13, background: minimalMode ? (isDark ? "#e6e6e4" : "#191919") : (isDark ? "#ffffff22" : "#cbd5e1"), border: "none", cursor: "pointer", position: "relative", transition: "background 0.2s", flexShrink: 0 }}>
            <div style={{ width: 20, height: 20, borderRadius: "50%", background: "#fff", position: "absolute", top: 3, left: minimalMode ? 25 : 3, transition: "left 0.2s", boxShadow: "0 1px 4px rgba(0,0,0,0.2)" }} />
          </button>
        </div>
      </div>

      <div className="card rise" style={panel}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <div>
            <div style={{ fontWeight: 700, fontSize: 14, color: T.text }}>Interactive Sounds</div>
            <div style={{ fontSize: 12, color: T.textMuted }}>Sound effects for actions and achievements</div>
          </div>
          <button onClick={() => { const next = !soundOn; setSoundOn(next); if (next) playSound("toggle"); }} style={{ width: 48, height: 26, borderRadius: 13, background: soundOn ? col.primary : (isDark ? "#ffffff22" : "#cbd5e1"), border: "none", cursor: "pointer", position: "relative", transition: "background 0.2s" }}>
            <div style={{ width: 20, height: 20, borderRadius: "50%", background: "#fff", position: "absolute", top: 3, left: soundOn ? 25 : 3, transition: "left 0.2s", boxShadow: "0 1px 4px rgba(0,0,0,0.2)" }} />
          </button>
        </div>
      </div>

      <div className="card rise" style={panel}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12 }}>
          <div>
            <div style={{ fontWeight: 700, fontSize: 14, color: T.text }}>Math (LaTeX)</div>
            <div style={{ fontSize: 12, color: T.textMuted }}>Show math as real typeset symbols everywhere in the app — the Tutor, notes, and flashcards — instead of plain-text approximations like <span style={{ fontFamily: "ui-monospace, monospace" }}>x^2</span> or <span style={{ fontFamily: "ui-monospace, monospace" }}>1/2</span>.</div>
          </div>
          <button onClick={() => { const next = !latexMath; setLatexMath(next); if (soundOn) playSound("toggle"); }} title={latexMath ? "Turn off LaTeX math" : "Turn on LaTeX math"} style={{ width: 48, height: 26, borderRadius: 13, flexShrink: 0, background: latexMath ? col.primary : (isDark ? "#ffffff22" : "#cbd5e1"), border: "none", cursor: "pointer", position: "relative", transition: "background 0.2s" }}>
            <div style={{ width: 20, height: 20, borderRadius: "50%", background: "#fff", position: "absolute", top: 3, left: latexMath ? 25 : 3, transition: "left 0.2s", boxShadow: "0 1px 4px rgba(0,0,0,0.2)" }} />
          </button>
        </div>
      </div>
      </>}

      {tab === "account" && (
      <div className="card rise" style={{ ...panel, marginBottom: 0 }}>
        <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 4, color: T.text }}>Send Feedback</div>
        <div style={{ fontSize: 12, color: T.textMuted, marginBottom: 12 }}>Ideas, bugs, or praise — goes straight to the team.</div>
        <FeedbackPanel col={col} isDark={isDark} T={T} addNotification={addNotification} />
      </div>
      )}
    </div>
  );
}
