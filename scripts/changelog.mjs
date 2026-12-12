// Builds src/lib/changelog.json from the git history: every 5 meaningful commits become one
// version (merges, README/lint/test-only and reverted commits are skipped). Run after pushing:
//   npm run changelog
// The JSON is committed because the deploy's git clone is shallow.
import { execSync } from "node:child_process";
import { writeFileSync } from "node:fs";

const raw = execSync('git log --no-merges --reverse --format="%h%x1f%ad%x1f%s" --date=short', { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
const SKIP = /^(initial commit|merge\b|revert\b|wip\b|lint|eslint|typo|readme|add greeting to readme|revise readme|update readme|bump\b|chore\b|test(s)?:|tmp\b|update what's new)/i;
const SKIP_ANY = /\b(readme|package-lock|\.gitignore|refactor|scaffold|dependency|dependencies|eslint|typescript types?|next\.config|tsconfig)\b/i;

const AREAS = [
  ["Study Folder", /\bstudy folder\b|\bfolder sync\b|\bconnected folder\b/i],
  ["AI Writer", /\bai writer\b|\bwriting mode\b/i],
  ["Accounts", /\bdelete account\b|\bsign[- ]?(in|up)\b|\blogin\b|\bpassword\b|\bverification\b/i],
  ["Send Feedback", /\bfeedback\b/i],
  ["Tutor", /\btutor\b|\bai chat\b|\bchatbot\b/i],
  ["Notes", /\bnotes?\b/i],
  ["AI Writer", /\bwrit(er|ing mode)\b/i],
  ["Flashcards", /\bflashcards?\b|\bsets?\b|\bdeck\b|\blearn mode\b/i],
  ["Tests & Quizzes", /\btests?\b|\bquiz/i],
  ["Calendar", /\bcalendar\b|\bevents?\b|\bstudy plans?\b/i],
  ["Resource Bin", /\bbin\b|\bresource\b|\bupload/i],
  ["Study Folder", /\bstudy folder\b|\bfolder sync\b|\bconnected folder\b/i],
  ["Camera", /\bcamera\b|\bphoto/i],
  ["Voice", /\bvoice\b|\bdictation\b|\bmic(rophone)?\b|\bwake word\b/i],
  ["Focus Mode", /\bfocus mode\b|\bfullscreen\b/i],
  ["Explore & Forums", /\bexplore\b|\bforums?\b|\bpublish/i],
  ["Badges & Streaks", /\bbadges?\b|\bstreaks?\b|\bxp\b/i],
  ["Progress", /\bprogress\b|\bscores?\b/i],
  ["Podcasts", /\bpodcast|\blisten\b/i],
  ["Settings", /\bsettings?\b|\bpermissions?\b|\blanguages?\b/i],
  ["Design", /\bminimal mode\b|\btheme\b|\bdark mode\b|\bdesign\b|\bglow\b|\banimation/i],
  ["Accounts", /\bsign[- ]?(in|up)\b|\blogin\b|\bauth\b|\baccount\b|\bemail\b/i],
  ["Tour", /\btour\b|\bonboarding\b/i],
  ["Home", /\bhome\b|\blanding\b/i],
];

const clean = (s) => {
  let t = s.replace(/\s+/g, " ").trim();
  // First sentence only; long ones are cut at a clause boundary.
  const first = t.split(/(?<=[a-z0-9)\]'"])\. (?=[A-Z])/)[0];
  t = first;
  if (t.length > 170) {
    const cut = Math.max(t.lastIndexOf("; ", 170), t.lastIndexOf(" — ", 170), t.lastIndexOf(", ", 170), t.lastIndexOf(" (", 170));
    t = cut > 60 ? t.slice(0, cut) : t.slice(0, t.lastIndexOf(" ", 165)) + "…";
  }
  t = t.replace(/\s*\([^)]*\/api\/[^)]*\)/g, "").replace(/;?\s*\/api\/\S+[^;]*/g, "").replace(/\bSupabase\b/g, "the server").replace(/\bVercel\b/g, "browser");
  if ((t.match(/\(/g) || []).length > (t.match(/\)/g) || []).length) t = t.slice(0, t.lastIndexOf("("));
  t = t.replace(/ templates for the server/, " templates").replace(/[.;,:\s—-]+$/, "").replace(/\s*\($/, "");
  return t.charAt(0).toUpperCase() + t.slice(1);
};
const kindOf = (s) => /^(fix|fixes|fixed|repair|restore|stop|prevent|don't|never)\b|\bbug\b|\bfix(es|ed)?\b|\bno (more|longer)\b|\bstuck\b|\bbroken\b|\bglitch/i.test(s) ? "fixed"
  : /^(add|adds|added|new|introduce|launch|ship|create|support)\b/i.test(s) ? "new" : "improved";
const areaOf = (s) => {
  const m = /^([A-Z][A-Za-z &/-]{2,24}):\s/.exec(s);
  if (m) { const hit = AREAS.find(([, re]) => re.test(m[1])); return hit ? hit[0] : m[1]; }
  const hit = AREAS.find(([, re]) => re.test(s));
  return hit ? hit[0] : "General";
};

const commits = raw.split("\n").filter(Boolean).map((l) => { const [hash, date, subject] = l.split("\x1f"); return { hash, date, subject }; })
  .filter((c) => c.subject && c.subject.length > 8 && !SKIP.test(c.subject) && !SKIP_ANY.test(c.subject));

const versions = [];
for (let i = 0; i < commits.length; i += 5) {
  const group = commits.slice(i, i + 5);
  const changes = group.filter((c) => clean(c.subject.replace(/^[A-Z][A-Za-z &/-]{2,24}:\s/, "")).length >= 14).map((c) => ({ kind: kindOf(c.subject), area: areaOf(c.subject), text: clean(c.subject.replace(/^[A-Z][A-Za-z &/-]{2,24}:\s/, "")) }));
  const count = {};
  changes.forEach((c) => { if (c.area !== "General") count[c.area] = (count[c.area] || 0) + 1; });
  const top = Object.entries(count).sort((a, b) => b[1] - a[1]).slice(0, 2).map(([a]) => a);
  versions.push({ date: group[group.length - 1].date, title: top.length ? `${top.join(", ")} update` : "Polish & fixes", changes });
}
// Numbering: 1.<month since launch>.<release in that month>.
const startMonth = (() => { const d = versions[0]?.date || "2026-07-01"; return Number(d.slice(0, 4)) * 12 + Number(d.slice(5, 7)) - 1; })();
const perMonth = {};
versions.forEach((v) => {
  const m = Number(v.date.slice(0, 4)) * 12 + Number(v.date.slice(5, 7)) - 1 - startMonth;
  perMonth[m] = (perMonth[m] ?? -1) + 1;
  v.version = `1.${m}.${perMonth[m]}`;
});
versions.reverse();
writeFileSync(new URL("../src/lib/changelog.json", import.meta.url), JSON.stringify({ generated: new Date().toISOString().slice(0, 10), versions }, null, 1) + "\n");
// Tiny file the app imports for "v1.x.y" (so the whole log isn't in the app bundle).
writeFileSync(new URL("../src/lib/changelog-latest.json", import.meta.url), JSON.stringify({ version: versions[0]?.version || "" }) + "\n");
console.log(`${versions.length} versions from ${commits.length} commits; latest ${versions[0]?.version}`);
