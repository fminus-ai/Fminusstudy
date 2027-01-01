import { ImageResponse } from "next/og";

// Branded social-share card generated at build time (no binary asset to ship).
// satori supports flexbox + a subset of CSS only — keep every multi-child node
// display:flex and avoid grid/advanced layout.
export const alt =
  "F-Minus — free study tools for every student: AI tutor, flashcards, calendar, and notes.";
export const size = { width: 1200, height: 630 };
export const contentType = "image/png";

export default function Image() {
  return new ImageResponse(
    (
      <div
        style={{
          width: "100%",
          height: "100%",
          display: "flex",
          flexDirection: "column",
          justifyContent: "space-between",
          background: "linear-gradient(135deg, #FEFBF3 0%, #F3E9D0 100%)",
          padding: "72px 80px",
          fontFamily: "sans-serif",
        }}
      >
        {/* wordmark */}
        <div style={{ display: "flex", alignItems: "center", gap: 20 }}>
          <svg width="76" height="76" viewBox="100 100 1054 1054">
            <defs>
              <linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stopColor="#1c7763" /><stop offset="0.7" stopColor="#1d7b66" /><stop offset="1" stopColor="#34a07f" /></linearGradient>
              <radialGradient id="t" cx="0.8" cy="0.85" r="0.6"><stop offset="0" stopColor="#e6f1de" /><stop offset="1" stopColor="#fbf9f0" /></radialGradient>
            </defs>
            <rect x="107" y="107" width="1040" height="1040" rx="232" fill="url(#t)" stroke="rgba(0,0,0,0.10)" strokeWidth="14" />
            <path transform="matrix(0.9 0 0 0.9 62.7 62.7)" d="M438 302 L975 302 L975 410 L560 410 L757 665 L940 665 L940 750 L822 750 L945 910 L840 940 L697 750 L508 750 L498 970 L358 1005 L432 310 Z M515 515 L632 665 L512 665 Z" fill="url(#g)" fillRule="evenodd" />
          </svg>
          <div style={{ color: "#0f766e", fontSize: 34, fontWeight: 700, letterSpacing: -1 }}>
            F-Minus
          </div>
        </div>

        {/* headline */}
        <div style={{ display: "flex", flexDirection: "column" }}>
          <div
            style={{
              color: "#134e48",
              fontSize: 68,
              fontWeight: 800,
              lineHeight: 1.05,
              letterSpacing: -2,
              maxWidth: 900,
            }}
          >
            Everything you need to actually learn
          </div>
          <div style={{ color: "#5b6b62", fontSize: 30, fontWeight: 500, marginTop: 24, maxWidth: 880 }}>
            An AI tutor, flashcards, a calendar, and notes — in one connected place.
          </div>
        </div>

        {/* footer badges */}
        <div style={{ display: "flex", alignItems: "center", gap: 16 }}>
          <div
            style={{
              display: "flex",
              padding: "11px 24px",
              borderRadius: 999,
              background: "#0d9488",
              color: "#fff",
              fontSize: 26,
              fontWeight: 700,
            }}
          >
            100% Free
          </div>
          <div
            style={{
              display: "flex",
              padding: "10px 22px",
              borderRadius: 999,
              background: "#FFFDF7",
              border: "1px solid rgba(13,148,136,0.4)",
              color: "#0f766e",
              fontSize: 26,
              fontWeight: 600,
            }}
          >
            Nonprofit · Built by students
          </div>
        </div>
      </div>
    ),
    { ...size }
  );
}
