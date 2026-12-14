import type { NextConfig } from "next";

// Baseline security headers applied to every response. Deliberately does NOT set a strict
// script-src/style-src CSP: this app renders entirely via inline style={{}} and Next injects
// inline bootstrap scripts, so a nonce-less strict policy would break the page and a full
// nonce setup needs a per-request proxy. The XSS risk that mattered (untrusted model SVG) is
// neutralized at its source via DOMPurify, so here we take the high-value, no-breakage wins:
// clickjacking, MIME sniffing, referrer leakage, transport security, and feature lockdown.
const securityHeaders = [
  // Clickjacking — belt (legacy) and suspenders (modern CSP directive, below).
  { key: "X-Frame-Options", value: "DENY" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  // Force HTTPS for two years incl. subdomains (Render already serves TLS).
  { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains; preload" },
  // Lock down powerful features the app never uses. Camera (self) and mic (self) stay open —
  // "Take a photo" (CameraCapture) and dictation both genuinely use them; this header used to
  // block camera outright with a stale "the app never uses it" assumption, which silently broke
  // every camera feature in every real browser regardless of what the student allowed — a
  // Permissions-Policy denial isn't something any browser permission prompt can override.
  { key: "Permissions-Policy", value: "camera=(self), geolocation=(), payment=(), usb=(), microphone=(self)" },
  // Targeted CSP: stop framing/embedding and plugin/base-tag injection without touching scripts/styles.
  { key: "Content-Security-Policy", value: "frame-ancestors 'none'; object-src 'none'; base-uri 'self'" },
];

const nextConfig: NextConfig = {
  // Which commit this build came from (Render sets RENDER_GIT_COMMIT, Vercel VERCEL_GIT_COMMIT_SHA), shown
  // in small print at the bottom of the phone menu so it's easy to tell whether a deploy landed.
  env: {
    NEXT_PUBLIC_BUILD_COMMIT: (process.env.RENDER_GIT_COMMIT || process.env.VERCEL_GIT_COMMIT_SHA || "").slice(0, 7),
  },
  // The old Render copy (f-minus.onrender.com) forwards every visit — any page, any link from an
  // old email, query string and #hash included — to the real site, so nobody lands on Render.
  async redirects() {
    return [{
      source: "/:path*",
      has: [{ type: "host", value: "f-minus.onrender.com" }],
      destination: "https://www.fminus.study/:path*",
      permanent: true,
    }];
  },
  async headers() {
    return [{ source: "/:path*", headers: securityHeaders }];
  },
};

export default nextConfig;
