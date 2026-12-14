// Sends an email to the team inbox (FEEDBACK_TO, default fminusstudy@gmail.com).
// Resend when RESEND_API_KEY is set (FEEDBACK_FROM = a verified sender), otherwise FormSubmit
// (no key needed — the very first message makes FormSubmit email the inbox an "Activate" link
// that has to be clicked once; until then messages aren't delivered). Server-only.

const TO = process.env.FEEDBACK_TO || "fminusstudy@gmail.com";
const RESEND_KEY = process.env.RESEND_API_KEY;
const FROM = process.env.FEEDBACK_FROM || "F-Minus Feedback <onboarding@resend.dev>";
const SITE = process.env.NEXT_PUBLIC_SITE_URL || "https://www.fminus.study";

export const escHtml = (s: unknown) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] as string);

export async function sendTeamEmail(mail: { subject: string; plain: string; html: string; attachments?: { filename: string; content: string }[] }, replyTo = "") {
  if (RESEND_KEY) {
    const r = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${RESEND_KEY}`, "Content-Type": "application/json" },
      signal: AbortSignal.timeout(8000),
      body: JSON.stringify({ from: FROM, to: [TO], subject: mail.subject, text: mail.plain, html: mail.html, ...(mail.attachments?.length ? { attachments: mail.attachments } : {}), ...(replyTo ? { reply_to: replyTo } : {}) }),
    });
    if (!r.ok) console.error("[mail] Resend failed", r.status, (await r.text().catch(() => "")).slice(0, 300));
    return r.ok;
  }
  const r = await fetch(`https://formsubmit.co/ajax/${encodeURIComponent(TO)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json", Origin: SITE, Referer: `${SITE}/` },
    signal: AbortSignal.timeout(8000),
    body: JSON.stringify({ _subject: mail.subject, _template: "box", _captcha: "false", ...(replyTo ? { _replyto: replyTo } : {}), Report: mail.plain }),
  });
  const data = await r.json().catch(() => ({}));
  const ok = r.ok && String(data?.success) !== "false";
  // FormSubmit's usual failure is "needs Activation": its first message emails the inbox an
  // Activate link that has to be clicked once. The reason shows up in the server logs.
  if (!ok) console.error("[mail] FormSubmit failed", r.status, JSON.stringify(data).slice(0, 300));
  return ok;
}
