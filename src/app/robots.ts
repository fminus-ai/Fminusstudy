import type { MetadataRoute } from "next";
import { SITE_URL } from "./site";

export default function robots(): MetadataRoute.Robots {
  return {
    rules: {
      userAgent: "*",
      allow: "/",
      // The API route isn't a page — no reason for crawlers to hit it. /analytics is the
      // private research dashboard, gated by a secret key but still not something to index.
      disallow: ["/api/", "/analytics"],
    },
    sitemap: `${SITE_URL}/sitemap.xml`,
    host: SITE_URL,
  };
}
