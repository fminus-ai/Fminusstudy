import type { Metadata } from "next";
import LegalPage from "@/components/LegalPage";
import { CONTACT_EMAIL } from "@/app/site";

export const metadata: Metadata = {
  alternates: { canonical: "/terms" },
  title: "Terms of Service",
  description: "The simple terms for using F-Minus AI.",
};

export default function Terms() {
  return (
    <LegalPage title="Terms of Service" lastUpdated="December 4, 2026">
      <p>
        F-Minus AI is a free, nonprofit study app. By using it, you agree to these simple
        terms. We’ve kept them short and readable.
      </p>

      <h2>Who can use F-Minus</h2>
      <p>
        You must be at least 13 years old to create an F-Minus account. If you’re under 18,
        please make sure a parent or guardian is okay with you using F-Minus and has read these
        terms. If we learn that someone under 13 has made an account, we’ll delete it and its
        data. Parents can email us at <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a> to
        ask us to do this.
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

      <h2>Academic honesty</h2>
      <p>F-Minus is for learning, not for cheating. Please don’t:</p>
      <ul>
        <li>Plagiarize — don’t hand in work from F-Minus or its AI as your own where your school doesn’t allow it.</li>
        <li>Use F-Minus to cheat on tests, quizzes, or assignments, or to share answer keys.</li>
        <li>Copy other people’s notes, flashcards, or other work and pass it off as yours.</li>
        <li>Upload or share material you don’t have the right to share (for example, someone else’s copyrighted work).</li>
      </ul>

      <h2>Respect our work</h2>
      <p>
        F-Minus — its code, design, layout, colors, features, ideas, name, logo, and writing —
        is our original work, made with a lot of care. You may use the app to study, but you may
        not:
      </p>
      <ul>
        <li>Copy, reproduce, or imitate any part of F-Minus, including its code, design, layout, features, or ideas.</li>
        <li>Build or publish a copy or clone of F-Minus, or something made to look or work like it.</li>
        <li>Reverse engineer, scrape, or download the app’s code, content, or data, except your own content.</li>
        <li>Use our name, logo, or branding without written permission.</li>
      </ul>
      <p>
        Please respect the work that went into F-Minus, the same way we respect yours. If you’d
        like to use something of ours, just ask us first.
      </p>

      <h2>Your content</h2>
      <p>
        The notes, flashcards, and other content you create are yours. You grant us only the
        permission needed to store and display that content back to you so the app works. If you
        choose to make a set or note public, you also let us show it to other students in Explore
        (it’s checked first). Sharing is permanent — see the{" "}
        <a href="/sharing">Explore Sharing Policy</a> for the rules for sharing and using shared
        material. See
        our <a href="/privacy">Privacy Policy</a> for how your data is handled.
      </p>

      <h2>Your feedback</h2>
      <p>
        We read and use your feedback to make F-Minus better. When you send us ideas or
        suggestions, you agree we may use them to improve F-Minus freely, without owing you
        anything for them. Thank you — it genuinely shapes what we build.
      </p>

      <h2>AI features can be wrong</h2>
      <p>
        F-Minus uses AI for the tutor, generated flashcards and tests, note summaries, podcasts,
        and other features. AI is a study aid and it can make mistakes — including facts that
        sound right but aren’t. Always double-check important information against your class
        materials, and don’t rely on AI output as your only source, especially for graded work.
        We aren’t responsible for errors in AI-generated content.
      </p>

      <h2>Reporting content &amp; copyright complaints</h2>
      <p>
        If something shared in Explore is inappropriate, copied, an answer key, or contains
        personal information, tap <strong>Report</strong> on it — our team is notified and it’s
        hidden automatically after a few reports. If you believe content on F-Minus infringes
        your copyright, email <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a> with: what
        the work is, where it appears on F-Minus, your contact details, and a statement that you
        believe in good faith the use isn’t authorized and that your notice is accurate. We’ll
        review it and remove infringing material promptly. Accounts that repeatedly share
        infringing material may be closed. If your content was removed and you think it was a
        mistake, email us and we’ll take another look.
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
