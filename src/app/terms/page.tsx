import type { Metadata } from "next";
import LegalPage from "@/components/LegalPage";
import { CONTACT_EMAIL } from "@/app/site";

export const metadata: Metadata = {
  title: "Terms of Service",
  description: "The simple terms for using F-Minus AI.",
};

export default function Terms() {
  return (
    <LegalPage title="Terms of Service" lastUpdated="August 17, 2026">
      <p>
        F-Minus AI is a free, nonprofit study app. By using it, you agree to these simple
        terms. We’ve kept them short and readable.
      </p>

      <h2>Using F-Minus</h2>
      <ul>
        <li>F-Minus is free to use, and we intend to keep it that way.</li>
        <li>You’re responsible for keeping your account login secure.</li>
        <li>Use F-Minus for studying and learning — please don’t misuse it.</li>
      </ul>

      <h2>Acceptable use</h2>
      <p>When using F-Minus, please don’t:</p>
      <ul>
        <li>Break the law or use it to harm others.</li>
        <li>Upload content that is illegal, hateful, or infringes someone else’s rights.</li>
        <li>Try to hack, overload, disrupt, or abuse the service or its AI features.</li>
        <li>Attempt to access other users’ accounts or data.</li>
      </ul>
      <p>
        We may suspend accounts that abuse the service, in order to keep F-Minus safe and free
        for everyone.
      </p>

      <h2>Your content</h2>
      <p>
        The notes, flashcards, and other content you create are yours. You grant us only the
        permission needed to store and display that content back to you so the app works. See
        our <a href="/privacy">Privacy Policy</a> for how your data is handled.
      </p>

      <h2>The AI tutor</h2>
      <p>
        The AI tutor is a study aid and can make mistakes. Always double-check important
        information — don’t rely on it as your only source, especially for graded work.
      </p>

      <h2>“As is” &amp; availability</h2>
      <p>
        F-Minus is provided free, “as is,” without warranties. As a small nonprofit project, we
        can’t guarantee it will always be available or error-free, and we may change or
        discontinue features. To the extent allowed by law, we aren’t liable for damages arising
        from use of the app.
      </p>

      <h2>Changes to these terms</h2>
      <p>
        If we update these terms, we’ll change the “Last updated” date above. Continuing to use
        F-Minus after changes means you accept the updated terms.
      </p>

      <h2>Contact</h2>
      <p>
        Questions? Email us at{" "}
        <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>.
      </p>

      <p className="legal-note">
        These terms are written in plain language to be genuinely understandable. They are not
        legal advice.
      </p>
    </LegalPage>
  );
}
