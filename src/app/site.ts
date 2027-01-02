// Canonical public origin for the site, used by metadata, OG images, robots,
// and the sitemap. When a custom domain (e.g. https://f-minus.org) is set up,
// either set NEXT_PUBLIC_SITE_URL in the environment or update the fallback
// below — everything else derives from this one value.
// The bare fminus.study redirects to www, so a canonical/sitemap pointing at the bare domain
// sends Google a mixed signal (it lists both, and skips the favicon). Always use www.
export const SITE_URL = (
  process.env.NEXT_PUBLIC_SITE_URL || "https://www.fminus.study"
).replace(/\/$/, "").replace(/^https?:\/\/fminus\.study$/, "https://www.fminus.study");

// Public contact address, shown in the footer and legal pages. This is the live
// project inbox; when a custom domain + branded mailbox are set up, either point
// NEXT_PUBLIC_CONTACT_EMAIL at the new address or update the fallback here.
export const CONTACT_EMAIL =
  process.env.NEXT_PUBLIC_CONTACT_EMAIL || "fminusstudy@gmail.com";

// Public source repository.
export const GITHUB_URL = "https://github.com/jai-raj12/F-minus";

// Live fundraiser (kept here so every "support us" link points to one place).
export const DONATE_URL =
  "https://www.gofundme.com/f/fund-fminus-a-nonprofit-study-app-for-all";
