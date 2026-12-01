import Link from "next/link";
import BackToSite from "@/components/BackToSite";
import type { ReactNode } from "react";

// Shared shell for the standalone legal pages (Privacy, Terms). Server component —
// no client hooks. Theme-aware via a scoped <style> block so it reads cleanly in
// both light and dark without depending on the app's runtime theme system.
export default function LegalPage({
  title,
  lastUpdated,
  children,
}: {
  title: string;
  lastUpdated?: string;
  children: ReactNode;
}) {
  return (
    <div className="legal-root">
      <style>{`
        .legal-root {
          --bg: #e3f4ee; --fg: #16302a; --muted: #4f6560;
          --border: #bfe3d9; --accent: #0d7d70; --surface: #d3ece5;
          min-height: 100%; background: var(--bg); color: var(--fg);
          font-family: Inter, system-ui, -apple-system, sans-serif;
          line-height: 1.7; -webkit-font-smoothing: antialiased;
        }
        @media (prefers-color-scheme: dark) {
          .legal-root {
            --bg: #0c1f1c; --fg: #e2f0ed; --muted: #8fa6a1;
            --border: #1d3f3a; --accent: #5eead4; --surface: #123330;
          }
        }
        .legal-wrap { max-width: 760px; margin: 0 auto; padding: 32px 24px 80px;
          padding: calc(32px + env(safe-area-inset-top)) calc(24px + env(safe-area-inset-right)) calc(80px + env(safe-area-inset-bottom)) calc(24px + env(safe-area-inset-left)); }
        .legal-top { display: flex; align-items: center; justify-content: space-between;
          padding-bottom: 24px; border-bottom: 1px solid var(--border); margin-bottom: 40px; }
        .legal-brand { display: flex; align-items: center; gap: 10px; font-weight: 800;
          font-size: 16px; color: var(--fg); text-decoration: none; letter-spacing: -0.02em; }
        .legal-badge { width: 30px; height: 30px; border-radius: 8px; display: flex;
          align-items: center; justify-content: center; color: #fff; font-weight: 800;
          font-size: 17px; background: linear-gradient(135deg, #14b8a6, #0d9488); }
        .legal-back { color: var(--muted); text-decoration: none; font-size: 14px; font-weight: 600; }
        .legal-back:hover { color: var(--accent); }
        .legal-wrap h1 { font-size: clamp(28px, 5vw, 38px); font-weight: 800;
          letter-spacing: -0.03em; margin: 0 0 8px; }
        .legal-updated { color: var(--muted); font-size: 14px; margin: 0 0 36px; }
        .legal-wrap h2 { font-size: 20px; font-weight: 700; letter-spacing: -0.01em;
          margin: 40px 0 12px; }
        .legal-wrap h3 { font-size: 16px; font-weight: 700; margin: 22px 0 8px; }
        .legal-wrap h2[id] { scroll-margin-top: 24px; }
        .legal-wrap p { margin: 0 0 16px; color: var(--fg); }
        .legal-wrap ul { margin: 0 0 16px; padding-left: 22px; }
        .legal-wrap li { margin: 0 0 10px; }
        .legal-wrap a { color: var(--accent); }
        .legal-wrap strong { font-weight: 700; }
        .legal-note { background: var(--surface); border: 1px solid var(--border);
          border-radius: 12px; padding: 16px 18px; font-size: 14px; color: var(--muted);
          margin: 32px 0 0; }
      `}</style>
      <div className="legal-wrap">
        <div className="legal-top">
          <Link href="/" className="legal-brand">
            <span className="legal-badge">F</span>
            F-Minus AI
          </Link>
          <BackToSite className="legal-back" />
        </div>
        <h1>{title}</h1>
        {lastUpdated ? <p className="legal-updated">Last updated: {lastUpdated}</p> : <div style={{ height: 20 }} />}
        {children}
      </div>
    </div>
  );
}
