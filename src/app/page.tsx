import type { Metadata } from "next";
import FMinusAI from "@/components/FMinusAI";
import { SITE_URL, CONTACT_EMAIL, DONATE_URL } from "./site";

export const metadata: Metadata = { alternates: { canonical: "/" } };

// Structured data for Google: the site's name (so searches for "fminus" / "f minus" match the
// brand), the organization behind it, and its main pages — the pages Google can show as
// sitelinks under the top result. Google picks sitelinks itself; this just makes them obvious.
const jsonLd = [
  {
    "@context": "https://schema.org",
    "@type": "WebSite",
    name: "F-Minus",
    alternateName: ["F-Minus AI", "FMinus", "F Minus", "fminus.study"],
    url: `${SITE_URL}/`,
  },
  {
    "@context": "https://schema.org",
    "@type": "Organization",
    name: "F-Minus AI",
    alternateName: ["F-Minus", "FMinus"],
    url: `${SITE_URL}/`,
    logo: `${SITE_URL}/icon.png`,
    email: CONTACT_EMAIL,
    description: "A free, nonprofit study app built by students: an AI tutor, flashcards, a calendar, and notes in one place.",
    founder: [
      { "@type": "Person", name: "William Hu" },
      { "@type": "Person", name: "Jai Rajwat" },
    ],
    sameAs: [DONATE_URL],
  },
  {
    "@context": "https://schema.org",
    "@type": "SoftwareApplication",
    name: "F-Minus AI",
    applicationCategory: "EducationalApplication",
    operatingSystem: "Web",
    url: `${SITE_URL}/`,
    offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
  },
  {
    "@context": "https://schema.org",
    "@type": "ItemList",
    name: "F-Minus main pages",
    itemListElement: [
      ["Home", "/"],
      ["Sign up", "/signup"],
      ["Cofounders", "/cofounders"],
      ["FAQ", "/faq"],
      ["What's New", "/changelog"],
      ["Explore Sharing Policy", "/sharing"],
      ["Privacy Policy", "/privacy"],
    ].map(([name, path], i) => ({ "@type": "SiteNavigationElement", position: i + 1, name, url: `${SITE_URL}${path}` })),
  },
];

export default function Home() {
  return (
    <>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd).replace(/</g, "\\u003c") }} />
      <FMinusAI />
    </>
  );
}
