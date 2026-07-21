import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "F-Minus AI",
  description: "Study smarter — flashcards, quizzes, an AI tutor, and more.",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" className="h-full">
      <head>
        {/* The app's inline styles reference the literal "Inter" family, so load it here.
            JetBrains Mono is the accent face for stat numbers (XP, streak, level).
            Space Grotesk is Minimal mode's display face for page titles and big stats —
            one deliberate typeface pairing is what actually reads as "designed" rather
            than "default." Tabler Icons is Minimal mode's icon font (nav, tiles) — a real
            icon set instead of hand-drawn inline SVGs, per the reference mockup. */}
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="anonymous" />
        <link
          href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&family=JetBrains+Mono:wght@500;700&family=Space+Grotesk:wght@500;600;700&display=swap"
          rel="stylesheet"
        />
        <link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/@tabler/icons-webfont@latest/dist/tabler-icons.min.css" />
      </head>
      <body className="h-full">{children}</body>
    </html>
  );
}
