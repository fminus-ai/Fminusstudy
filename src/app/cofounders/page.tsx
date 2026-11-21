import type { Metadata } from "next";
import LegalPage from "@/components/LegalPage";

export const metadata: Metadata = {
  title: "Cofounders",
  description: "Meet the cofounders of F-Minus AI.",
};

// Fill in each bio below — any paragraphs you put in `bio` show up under the name.
const COFOUNDERS: { name: string; role: string; bio: string[] }[] = [
  { name: "William Hu", role: "Cofounder", bio: [] },
  {
    name: "Jai Rajwat",
    role: "Cofounder",
    bio: [
      "Jai is a student at Odle Middle School and a cofounder of F-Minus AI. With so many people around him building and publishing their own apps, he wanted to find out what that process was really like — and set out to build something that could genuinely help students study, no matter where they are. He and William hope to eventually reach over 10,000 students and give F-Minus the attention it deserves.",
      "Outside of F-Minus, he plays soccer and video games with his friends.",
    ],
  },
];

export default function Cofounders() {
  return (
    <LegalPage title="Cofounders">
      <style>{`
        .cf-grid { display: grid; gap: 20px; }
        .cf-card { background: var(--surface); border: 1px solid var(--border); border-radius: 16px; padding: 24px; }
        .cf-head { display: flex; align-items: center; gap: 16px; margin-bottom: 14px; }
        .cf-avatar { width: 56px; height: 56px; border-radius: 50%; flex-shrink: 0; display: flex;
          align-items: center; justify-content: center; color: #fff; font-weight: 800; font-size: 20px;
          background: linear-gradient(135deg, #14b8a6, #0d9488); }
        .cf-name { font-size: 20px; font-weight: 800; letter-spacing: -0.01em; margin: 0; }
        .cf-role { color: var(--muted); font-size: 14px; font-weight: 600; margin: 2px 0 0; }
        .cf-bio { min-height: 60px; }
        .cf-bio p:last-child { margin-bottom: 0; }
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
          </section>
        ))}
      </div>
    </LegalPage>
  );
}
