import type { MetadataRoute } from "next";
import { SITE_URL } from "./site";

// Single-page app — the landing page is the one indexable URL.
export default function sitemap(): MetadataRoute.Sitemap {
  return [
    {
      url: SITE_URL,
      lastModified: new Date(),
      changeFrequency: "weekly",
      priority: 1,
    },
  ];
}
