import { ImageResponse } from "next/og";

// Branded social-share card generated at build time (no binary asset to ship).
// satori supports flexbox + a subset of CSS only — keep every multi-child node
// display:flex and avoid grid/advanced layout.
export const alt =
  "F-Minus AI — free study tools for every student: AI tutor, flashcards, calendar, and notes.";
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
          <div
            style={{
              width: 72,
              height: 72,
              borderRadius: 18,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              background: "linear-gradient(135deg, #14b8a6, #0d9488)",
              color: "#fff",
              fontSize: 44,
              fontWeight: 800,
            }}
          >
            F
          </div>
          <div style={{ color: "#0f766e", fontSize: 34, fontWeight: 700, letterSpacing: -1 }}>
            F-Minus AI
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
