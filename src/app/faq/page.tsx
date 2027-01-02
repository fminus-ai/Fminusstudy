import type { Metadata } from "next";
import type { ReactNode } from "react";
import LegalPage from "@/components/LegalPage";
import FaqList from "@/components/FaqList";
import { CONTACT_EMAIL } from "@/app/site";

export const metadata: Metadata = {
  alternates: { canonical: "/faq" },
  title: "FAQ",
  description: "Answers to common questions about F-Minus, the free, nonprofit study app.",
};

const FAQS: { q: string; a: ReactNode }[] = [
  {
    q: "Is F-Minus really free?",
    a: (
      <>
        Yes. Creating an account and using the study tools is completely free, and we intend to
        keep it that way. F-Minus is a nonprofit, there’s no paywall and no ads.
      </>
    ),
  },
  {
    q: "Do I need to download anything?",
    a: (
      <>
        No. F-Minus runs in your browser and syncs across your devices automatically. Open it on
        your laptop, phone, or tablet and pick up right where you left off.
      </>
    ),
  },
  {
    q: "Is my progress saved?",
    a: (
      <>
        Everything, your sets, notes, calendar, and XP, saves to your account as you go, so you
        never lose your work.
      </>
    ),
  },
  {
    q: "What subjects does it work for?",
    a: (
      <>
        Any of them. Build study sets on any topic and ask the AI tutor about anything you’re
        studying, from biology to history to calculus.
      </>
    ),
  },
  {
    q: "Do I need a credit card to sign up?",
    a: (
      <>
        Never. Signing up takes seconds and asks for no payment details, just an account so your
        progress can be saved and synced.
      </>
    ),
  },
  {
    q: "Can I use F-Minus on my phone?",
    a: (
      <>
        Yes. F-Minus works in any modern mobile browser, and your account stays in sync with the
        desktop version automatically.
      </>
    ),
  },
  {
    q: "How does the AI tutor work?",
    a: (
      <>
        The tutor can explain concepts, check your work, and turn any topic into practice. It can
        also act on your behalf. It can jump to a page, launch a study session, build a test, or
        add a test to your calendar, just by asking in plain language.
      </>
    ),
  },
  {
    q: "Is the AI tutor always right?",
    a: (
      <>
        The tutor is a study aid and can make mistakes. Always double-check important information,
        and don’t rely on it as your only source, especially for graded work.
      </>
    ),
  },
  {
    q: "Is my data private?",
    a: (
      <>
        Your notes and study content are yours. We only use the permissions needed to store and
        show that content back to you. See our <a href="/privacy">Privacy Policy</a> for the full
        details.
      </>
    ),
  },
  {
    q: "Who built F-Minus?",
    a: (
      <>
        F-Minus was built by student co-founders William Hu, Jai Rajwat, and Ava, who set out to
        make the study tool they wished they’d had. Genuinely effective, actually connected, and
        free for everyone.
      </>
    ),
  },
  {
    q: "How can I support F-Minus?",
    a: (
      <>
        As a nonprofit, F-Minus runs on donations rather than tuition or ads. Contributions go
        toward the AI and hosting costs that keep every tool free. You can donate through our{" "}
        <a
          href="https://www.gofundme.com/f/fund-fminus-a-nonprofit-study-app-for-all"
          target="_blank"
          rel="noopener noreferrer"
        >
          GoFundMe campaign
        </a>
        .
      </>
    ),
  },
];

export default function FAQ() {
  return (
    <LegalPage title="Frequently asked questions" lastUpdated="August 24, 2026">
      <p style={{ marginTop: 28 }}>
        Everything you might want to know about F-Minus, in plain language. Still stuck?
        Email us at <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>.
      </p>

      <FaqList items={FAQS} />

      <p className="legal-note">
        Have a question that isn’t answered here? We’d love to hear it, reach out any time at{" "}
        <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>.
      </p>
    </LegalPage>
  );
}
