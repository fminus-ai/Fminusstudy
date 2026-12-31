import type { Metadata } from "next";
import LegalPage from "@/components/LegalPage";
import { CONTACT_EMAIL } from "@/app/site";

export const metadata: Metadata = {
  alternates: { canonical: "/privacy" },
  title: "Privacy Policy",
  description: "What information fminus.study collects, how it's used, and how it's protected.",
};

export default function Privacy() {
  return (
    <LegalPage title="fminus.study Privacy Policy" lastUpdated="December 4, 2026">
      <h2>Overview</h2>
      <p>
        This Privacy Policy explains what information fminus.study (&ldquo;the App&rdquo;) collects
        from users, how it&rsquo;s used, and how it&rsquo;s protected. By using the App, you agree to
        the practices described here.
      </p>

      <h2>Information We Collect</h2>
      <p>We collect the following information when you use the App:</p>
      <ul>
        <li><strong>Email address</strong> - collected when you create an account</li>
        <li><strong>Account information</strong> - your profile details tied to your account</li>
        <li><strong>Location data</strong> - collected to support app functionality that depends on where you are</li>
      </ul>

      <h2>How We Use Your Information</h2>
      <p>We use the information we collect to:</p>
      <ul>
        <li>Create and maintain your account</li>
        <li>Provide location-based features of the App</li>
        <li>Communicate with you about your account or the App</li>
        <li>Maintain and improve the App&rsquo;s functionality</li>
      </ul>

      <h2>Third-Party Services We Use</h2>
      <p>
        The App relies on the following third-party services to operate, and your data may pass
        through them:
      </p>
      <ul>
        <li><strong>Vercel</strong> - hosts the App and serves it to your browser</li>
        <li><strong>Supabase</strong> - stores account data and app data in a database</li>
      </ul>
      <p>
        Each of these providers has its own privacy practices governing the data they process on
        our behalf.
      </p>

      <h2>Data Storage and Security</h2>
      <p>
        Your data is stored using Supabase&rsquo;s database infrastructure. We take reasonable
        measures to protect your information, but no method of electronic storage or transmission
        is 100% secure, and we cannot guarantee absolute security.
      </p>

      <h2>Cookies and Local Storage</h2>
      <p>
        The App uses only essential local storage needed for basic functionality, such as keeping
        you signed in. We do not use advertising or tracking cookies.
      </p>
      <p>
        With your consent (asked the first time you visit, and changeable anytime in Settings),
        the App also logs anonymous, aggregate usage events — such as which pages get used and how
        long a study session lasts — to help us understand and improve F-Minus. This data is never
        sold, never shared with advertisers, and is never tied back to you individually by anyone
        outside the team maintaining the App. Declining has no effect on anything the App itself
        does for you.
      </p>

      <h2>Children&rsquo;s Privacy</h2>
      <p>
        F-Minus is not for children under 13, and we don&rsquo;t knowingly collect personal
        information from them. Sign-up asks for your birth year, and accounts can&rsquo;t be
        created by anyone under 13 (we store only that you are 13 or older, not your birth
        year). If we learn that a child under 13 has given us personal information, we will
        delete it. Parents or guardians who believe this has happened can contact us using the
        information below.
      </p>

      <h2>Your Rights and Choices</h2>
      <p>
        You can request to access, correct, or delete your personal information at any time by
        contacting us using the information below.
      </p>

      <h2>Changes to This Policy</h2>
      <p>
        We may update this Privacy Policy from time to time. Changes will be posted on this page
        with an updated effective date.
      </p>

      <h2>Contact Us</h2>
      <p>
        If you have questions about this Privacy Policy, contact us at:{" "}
        <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>
      </p>
    </LegalPage>
  );
}
