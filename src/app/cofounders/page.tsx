import type { Metadata } from "next";
import LegalPage from "@/components/LegalPage";
import { COFOUNDERS } from "@/lib/cofounders";

export const metadata: Metadata = {
  alternates: { canonical: "/cofounders" },
  title: "Cofounders",
  description: "Meet William Hu and Jai Rajwat, the student cofounders of F-Minus — the free, nonprofit study app.",
};


export default function Cofounders() {
  return (
    <LegalPage title="Cofounders">
      <style>{`
        .legal-wrap { max-width: 1040px; }
        .cf-grid { display: grid; gap: 20px; grid-template-columns: repeat(2, 1fr); align-items: start; }
        @media (max-width: 760px) { .cf-grid { grid-template-columns: 1fr; } }
        .cf-card { background: var(--surface); border: 1px solid var(--border); border-radius: 16px; padding: 24px; }
        .cf-head { display: flex; align-items: center; gap: 16px; margin-bottom: 14px; }
        .cf-avatar { width: 56px; height: 56px; border-radius: 50%; flex-shrink: 0; display: flex;
          align-items: center; justify-content: center; color: #fff; font-weight: 800; font-size: 20px;
          background: linear-gradient(135deg, #14b8a6, #0d9488); }
        .cf-name { font-size: 20px; font-weight: 800; letter-spacing: -0.01em; margin: 0; }
        .cf-role { color: var(--muted); font-size: 14px; font-weight: 600; margin: 2px 0 0; }
        .cf-bio { min-height: 60px; }
        .cf-bio p:last-child { margin-bottom: 0; }
        .cf-links { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 14px; }
        .cf-links .cf-link { display: inline-flex; align-items: center; gap: 6px; padding: 6px 14px; border-radius: 999px;
          border: none; background: linear-gradient(135deg, #14b8a6, #0d9488); color: #0b1a17; font-size: 13.5px;
          font-weight: 700; text-decoration: none; }
        .cf-link:hover { filter: brightness(1.07); }
      `}</style>
      <div className="cf-grid">
        {COFOUNDERS.map((c) => (
          <section key={c.name} className="cf-card">
            <div className="cf-head">
              <div className="cf-avatar">{c.name.split(" ").map((w) => w[0]).join("")}</div>
              <div>
                <h2 className="cf-name">{c.name}</h2>
                <p className="cf-role">{c.role}</p>
              </div>
            </div>
            <div className="cf-bio">
              {c.bio.map((para, i) => <p key={i}>{para}</p>)}
            </div>
            {c.links?.length ? (
              <div className="cf-links">
                {c.links.map((l) => (
                  <a key={l.href} className="cf-link" href={l.href} target="_blank" rel="noopener noreferrer">{l.label} ↗</a>
                ))}
              </div>
            ) : null}
          </section>
        ))}
      </div>
    </LegalPage>
  );
}
