// Canonical public origin for the site, used by metadata, OG images, robots,
// and the sitemap. When a custom domain (e.g. https://f-minus.org) is set up,
// either set NEXT_PUBLIC_SITE_URL in the environment or update the fallback
// below — everything else derives from this one value.
export const SITE_URL = (
  process.env.NEXT_PUBLIC_SITE_URL || "https://f-minus.onrender.com"
).replace(/\/$/, "");

// Public contact address, shown in the footer and legal pages. NOTE: this is the
// *intended* address on the upcoming custom domain — it does not receive mail until
// that domain + inbox are set up. Until then, swap in a working address (e.g. a
// Gmail) so contact links don't bounce.
export const CONTACT_EMAIL =
  process.env.NEXT_PUBLIC_CONTACT_EMAIL || "hello@f-minus.org";

// Public source repository.
export const GITHUB_URL = "https://github.com/jai-raj12/F-minus";

// Live fundraiser (kept here so every "support us" link points to one place).
export const DONATE_URL =
  "https://www.gofundme.com/f/fund-fminus-a-nonprofit-study-app-for-all";
