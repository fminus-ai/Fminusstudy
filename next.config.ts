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
  // Lock down powerful features the app never uses; keep mic (self) for dictation.
  { key: "Permissions-Policy", value: "camera=(), geolocation=(), payment=(), usb=(), microphone=(self)" },
  // Targeted CSP: stop framing/embedding and plugin/base-tag injection without touching scripts/styles.
  { key: "Content-Security-Policy", value: "frame-ancestors 'none'; object-src 'none'; base-uri 'self'" },
];

const nextConfig: NextConfig = {
  async headers() {
    return [{ source: "/:path*", headers: securityHeaders }];
  },
};

export default nextConfig;
