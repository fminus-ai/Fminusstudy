import type { Metadata } from "next";
import LegalPage from "@/components/LegalPage";
import { CONTACT_EMAIL } from "@/app/site";

export const metadata: Metadata = {
  title: "Privacy Policy",
  description: "How F-Minus AI handles your data — in plain language.",
};

export default function Privacy() {
  return (
    <LegalPage title="Privacy Policy" lastUpdated="August 17, 2026">
      <p>
        F-Minus AI is a free, nonprofit study app built by students. We think a privacy
        policy should be readable, so here it is in plain language: what we collect, why,
        and what we never do.
      </p>

      <h2>The short version</h2>
      <ul>
        <li>We collect only what we need to run the app and save your progress.</li>
        <li>We <strong>do not sell your data</strong>, show ads, or run advertising trackers.</li>
        <li>Your notes, flashcards, and study data belong to you.</li>
        <li>You can ask us to delete your account and data at any time.</li>
      </ul>

      <h2>What we collect</h2>
      <ul>
        <li>
          <strong>Account info.</strong> When you sign up, we store your email address and a
          securely hashed password. Passwords are handled by our authentication provider — we
          never see or store your actual password.
        </li>
        <li>
          <strong>Your study content.</strong> The flashcards, notes, calendar events, and
          progress (XP, streaks, badges) you create are saved to your account so they sync
          across your devices.
        </li>
        <li>
          <strong>Tutor messages.</strong> When you use the AI tutor, the messages you send are
          processed to generate a response (see “Service providers” below). Don’t share
          sensitive personal information in tutor chats.
        </li>
      </ul>

      <h2>What we don’t do</h2>
      <ul>
        <li>We don’t sell, rent, or trade your personal information.</li>
        <li>We don’t show ads or use advertising/tracking cookies.</li>
        <li>We don’t read your notes or study content except as needed to provide the service.</li>
      </ul>

      <h2>Service providers</h2>
      <p>
        To run F-Minus, we rely on a few trusted providers, and your data passes through them
        only to make the app work:
      </p>
      <ul>
        <li><strong>Supabase</strong> — secure account authentication and data storage.</li>
        <li><strong>Google (Gemini API)</strong> — powers the AI tutor’s responses. Messages you send to the tutor are processed by Google to generate replies.</li>
        <li><strong>Render</strong> — hosting for the website.</li>
      </ul>

      <h2>Cookies &amp; local storage</h2>
      <p>
        We use a small amount of browser storage to keep you signed in. We don’t use
        third-party advertising cookies. If we ever add analytics, we’ll use a
        privacy-friendly service that doesn’t collect personal information, and we’ll update
        this page.
      </p>

      <h2>Children’s privacy</h2>
      <p>
        F-Minus is designed for students, and we know some of our users are under 13. We
        collect as little as possible and never use student data for advertising. If you are
        under 13, please use F-Minus with a parent or guardian’s permission. Parents or
        guardians can contact us at any time to review or delete their child’s information.
      </p>

      <h2>Keeping your data safe</h2>
      <p>
        Data is encrypted in transit, and each account’s data is isolated so users can only
        access their own. No system is perfectly secure, but we take reasonable steps to
        protect your information.
      </p>

      <h2>Deleting your data</h2>
      <p>
        You can request deletion of your account and associated data by emailing us at{" "}
        <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>. We’ll take care of it.
      </p>

      <h2>Changes to this policy</h2>
      <p>
        If we update this policy, we’ll change the “Last updated” date above. Significant
        changes will be noted on the site.
      </p>

      <h2>Contact</h2>
      <p>
        Questions about privacy? Email us at{" "}
        <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>.
      </p>

      <p className="legal-note">
        This policy is written in plain language to be genuinely understandable. It reflects how
        F-Minus actually works today and is not legal advice.
      </p>
    </LegalPage>
  );
}
