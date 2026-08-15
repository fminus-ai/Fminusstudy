// Canonical public origin for the site, used by metadata, OG images, robots,
// and the sitemap. When a custom domain (e.g. https://f-minus.org) is set up,
// either set NEXT_PUBLIC_SITE_URL in the environment or update the fallback
// below — everything else derives from this one value.
export const SITE_URL = (
  process.env.NEXT_PUBLIC_SITE_URL || "https://f-minus.onrender.com"
).replace(/\/$/, "");
