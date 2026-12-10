import type { MetadataRoute } from "next";

// "Add to Home Screen" (iPad/iPhone/Android) opens F-Minus as its own full-screen app with no
// browser bars — the clean full screen (no Safari ✕) for focus mode on iPad.
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "F-Minus AI",
    short_name: "F-Minus",
    description: "Free study tools for every student.",
    start_url: "/",
    display: "standalone",
    background_color: "#ffffff",
    theme_color: "#ffffff",
    icons: [
      { src: "/favicon.ico", sizes: "any", type: "image/x-icon" },
      { src: "/icon-192.png", sizes: "192x192", type: "image/png" },
      { src: "/icon-512.png", sizes: "512x512", type: "image/png" },
    ],
  };
}
