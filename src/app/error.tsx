"use client";

// App-wide error boundary. Next.js renders this in place of the page whenever the
// FMinusAI tree throws during render — e.g. the rules-of-hooks crash that used to
// white-screen the entire app after finishing a Learn session. Instead of a blank
// page, the user gets a recover card: reset() re-renders the same route (clears a
// transient error), and a hard reload is the fallback if the state is wedged.
import { useEffect } from "react";

export default function Error({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    // Surface it in the console/observability rather than swallowing it silently.
    console.error("App crashed:", error);
  }, [error]);

  return (
    <div
      style={{
        minHeight: "100vh",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        background: "#0b1220",
        color: "#e2e8f0",
        fontFamily: "Inter, system-ui, sans-serif",
        padding: 24,
      }}
    >
      <div
        style={{
          maxWidth: 440,
          width: "100%",
          background: "#111a2b",
          border: "1px solid #1e2b44",
          borderRadius: 16,
          padding: "32px 28px",
          textAlign: "center",
          boxShadow: "0 20px 60px rgba(0,0,0,0.4)",
        }}
      >
        <div style={{ fontSize: 40, marginBottom: 12 }}>😵‍💫</div>
        <h1 style={{ fontSize: 20, fontWeight: 800, margin: "0 0 8px" }}>
          Something went wrong
        </h1>
        <p style={{ fontSize: 14, lineHeight: 1.6, color: "#94a3b8", margin: "0 0 22px" }}>
          The page hit an unexpected error. Your saved sets and progress are safe —
          try again, and reload if it keeps happening.
        </p>
        <div style={{ display: "flex", gap: 10, justifyContent: "center" }}>
          <button
            onClick={() => reset()}
            style={{
              background: "#3b82f6",
              color: "#fff",
              border: "none",
              borderRadius: 10,
              padding: "11px 20px",
              fontSize: 14,
              fontWeight: 700,
              cursor: "pointer",
            }}
          >
            Try again
          </button>
          <button
            onClick={() => window.location.reload()}
            style={{
              background: "transparent",
              color: "#e2e8f0",
              border: "1px solid #2b3b57",
              borderRadius: 10,
              padding: "11px 20px",
              fontSize: 14,
              fontWeight: 700,
              cursor: "pointer",
            }}
          >
            Reload
          </button>
        </div>
      </div>
    </div>
  );
}
