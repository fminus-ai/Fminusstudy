import type { Metadata } from "next";
import LegalPage from "@/components/LegalPage";

export const metadata: Metadata = {
  title: "Cofounders",
  description: "Meet the cofounders of F-Minus AI.",
};

// Fill in each bio below — any paragraphs you put in `bio` show up under the name.
const COFOUNDERS: { name: string; role: string; bio: string[] }[] = [
  {
    name: "William Hu",
    role: "Cofounder",
    bio: [
      "Born in Hershey, Pennsylvania and now an eighth-grade student at BASIS Independent Bellevue, William Hu is an accomplished young pianist and the co-founder of fminus, an all-in-one study application.",
      "William’s artistry has been recognized through numerous competition honors, including multiple Gold Prizes at the Sonafest Piano Competition, the Seattle International Piano Festival (SIPF), and the Classical Viennese International Festival, as well as second place at the Outstanding Artist Piano Competition (OAPC, Washington State Music Teachers Association), and additional honors from the Chopin Northwest Piano Competition, the Performing Arts Festival of the Eastside (PAFE), EMTA, and the Seattle International Bach Festival.",
      "William currently studies with Dr. Sasha Starcevich and has previously worked with Dr. Anastasia Solomatina. He has also participated in masterclasses and lessons with distinguished pianists including Ning An, Spencer Myer, Carol Leone, and Shirley Yoo.",
      "William serves as Vice President of Strategy, Policy, and Civic Affairs for Vancouver Piano Sessions (VPS). Above all, he is a competitive tennis player and performs as a flutist in his school band.",
      "William wants to build fminus into something that genuinely helps students. Alongside co-founder Jai, he is building fminus around a simple belief: that studying shouldn’t just get someone through the next test, but build habits that stick with them well beyond graduation. William sees fminus as a tool for helping students develop healthy, lasting study habits, and he and Jai are committed to building it into something that reaches students far beyond their own school.",
    ],
  },
  {
    name: "Jai Rajwat",
    role: "Cofounder",
    bio: [
      "Jai is currently a student at Odle Middle School and a cofounder of F-Minus AI. With so many people around him building and publishing their own apps, I wanted to find out what that process was really like — and set out to build something that could genuinely help students study, no matter where they are.",
      "Outside of coding, I enjoy playing soccer with my friends.",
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
