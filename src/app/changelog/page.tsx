import type { Metadata } from "next";
import LegalPage from "@/components/LegalPage";
import data from "@/lib/changelog.json";

export const metadata: Metadata = {
  alternates: { canonical: "/changelog" },
  title: "What's New",
  description: "Every F-Minus release: new features, improvements and fixes.",
};

type Change = { kind: "new" | "improved" | "fixed"; area: string; text: string };
type Version = { version: string; date: string; title: string; changes: Change[] };

const KIND = {
  new: { label: "New", order: 0 },
  improved: { label: "Improved", order: 1 },
  fixed: { label: "Fixed", order: 2 },
} as const;

const fmt = (d: string) => new Date(d + "T12:00:00").toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" });

function Release({ v, latest }: { v: Version; latest?: boolean }) {
  const groups = (Object.keys(KIND) as (keyof typeof KIND)[])
    .map((k) => ({ k, items: v.changes.filter((c) => c.kind === k) }))
    .filter((g) => g.items.length);
  return (
    <>
      {v.title && (
        <>
          <div className="cl-head">
            <span className="cl-ver">v{v.version}</span>
            {latest && <span className="cl-latest">Latest</span>}
            <span className="cl-date">{fmt(v.date)}</span>
          </div>
          <h2 className="cl-title">{v.title}</h2>
        </>
      )}
      {groups.map((g) => (
        <div key={g.k} className="cl-group">
          <div className={`cl-kind cl-${g.k}`}>{KIND[g.k].label}</div>
          <ul>
            {g.items.map((c, i) => (
              <li key={i}>{c.area !== "General" && <b>{c.area}: </b>}{c.text}.</li>
            ))}
          </ul>
        </div>
      ))}
    </>
  );
}

export default function Changelog() {
  const versions = (data as { versions: Version[] }).versions;
  const open = versions.slice(0, 6);
  const older = versions.slice(6);
  return (
    <LegalPage title="What's New">
      <style>{`
        .cl-intro { color: var(--muted); margin: -8px 0 28px; }
        .cl-card { background: var(--surface); border: 1px solid var(--border); border-radius: 16px; padding: 22px 24px; margin-bottom: 16px; }
        .cl-head { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
        .cl-ver { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-weight: 800; font-size: 13px; padding: 3px 10px; border-radius: 999px; background: var(--accent); color: #fff; }
        .cl-latest { font-size: 11px; font-weight: 800; letter-spacing: .06em; text-transform: uppercase; color: var(--accent); border: 1.5px solid var(--accent); border-radius: 999px; padding: 2px 8px; }
        .cl-date { color: var(--muted); font-size: 13px; font-weight: 600; margin-left: auto; }
        .cl-card .cl-title { font-size: 19px; font-weight: 800; letter-spacing: -0.01em; margin: 10px 0 6px; padding: 0; border: 0; }
        .cl-group { margin-top: 12px; }
        .cl-kind { display: inline-block; font-size: 11px; font-weight: 800; letter-spacing: .06em; text-transform: uppercase; padding: 2px 8px; border-radius: 6px; }
        .cl-new { background: #0d948822; color: var(--accent); }
        .cl-improved { background: #2563eb1f; color: #3b82f6; }
        .cl-fixed { background: #d977061f; color: #d97706; }
        .cl-group ul { margin: 6px 0 0; padding-left: 20px; }
        .cl-group li { margin: 4px 0; line-height: 1.55; font-size: 14.5px; }
        .cl-group li b { font-weight: 700; }
        details.cl-card > summary { cursor: pointer; list-style: none; }
        details.cl-card > summary::-webkit-details-marker { display: none; }
        details.cl-card > summary .cl-title { margin-bottom: 0; }
        details.cl-card > summary .cl-title::after { content: " ▸"; color: var(--muted); font-weight: 600; }
        details.cl-card[open] > summary .cl-title::after { content: " ▾"; }
        .cl-older { font-size: 13px; font-weight: 800; letter-spacing: .06em; text-transform: uppercase; color: var(--muted); margin: 28px 0 12px; }
      `}</style>
      <p className="cl-intro">Everything we&apos;ve shipped in F-Minus — new features, improvements and fixes, newest first.</p>
      {open.map((v, i) => (
        <section key={v.version} className="cl-card"><Release v={v} latest={i === 0} /></section>
      ))}
      {older.length > 0 && <div className="cl-older">Earlier releases</div>}
      {older.map((v) => (
        <details key={v.version} className="cl-card">
          <summary>
            <div className="cl-head"><span className="cl-ver">v{v.version}</span><span className="cl-date">{fmt(v.date)}</span></div>
            <h2 className="cl-title">{v.title}</h2>
          </summary>
          <Release v={{ ...v, title: "" }} />
        </details>
      ))}
    </LegalPage>
  );
}
