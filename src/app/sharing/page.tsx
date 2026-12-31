import type { Metadata } from "next";
import LegalPage from "@/components/LegalPage";
import { CONTACT_EMAIL } from "@/app/site";

export const metadata: Metadata = {
  alternates: { canonical: "/sharing" },
  title: "Explore Sharing Policy",
  description: "The rules for sharing sets and notes to Explore, and for using what other students share.",
};

export default function SharingPolicy() {
  return (
    <LegalPage title="Explore Sharing Policy" lastUpdated="November 22, 2026">
      <p>
        Explore is where F-Minus students share their own flashcard sets and notes with each other.
        It only works if what&rsquo;s shared is real, original, and safe, and if everyone who uses
        it is fair to the people who made it. This policy explains the rules for{" "}
        <a href="#sharers">sharing</a> and for <a href="#viewers">using what others share</a>.
        It&rsquo;s part of our <a href="/terms">Terms of Service</a>.
      </p>

      <h2 id="sharers">For sharers</h2>

      <h3>What you can share</h3>
      <p>Only your own original study material, for example:</p>
      <ul>
        <li>Notes, summaries, and study guides you wrote yourself, in your own words.</li>
        <li>Flashcard sets you made.</li>
        <li>Practice questions and explanations you wrote.</li>
      </ul>

      <h3>What you can&rsquo;t share</h3>
      <ul>
        <li><strong>Other people&rsquo;s work:</strong> textbook pages, teacher or professor slides, handouts, worksheets, published study guides, or text copied from websites like Wikipedia. Even if it&rsquo;s useful, it isn&rsquo;t yours to share.</li>
        <li><strong>Something already on Explore:</strong> including a copy of someone else&rsquo;s set or note with a few words changed, or your own item shared twice.</li>
        <li><strong>Cheating material:</strong> answer keys for real tests, quizzes, or homework, or anything meant to be handed in instead of learned.</li>
        <li><strong>Personal information:</strong> anyone&rsquo;s phone number, email, address, social media handle, or private details about other students or teachers.</li>
        <li><strong>Inappropriate content:</strong> anything sexual, hateful, bullying, violent, about self-harm or drugs, or otherwise not okay for school.</li>
        <li><strong>Low-quality or misleading content:</strong> gibberish, test text, unreadable scans, very incomplete material, spam, or information you know is wrong.</li>
      </ul>

      <h3>Getting it right</h3>
      <ul>
        <li>Give it a <strong>title</strong> that says what it&rsquo;s about, and a <strong>subject</strong> or class (like &ldquo;Bio 101&rdquo;) that matches what&rsquo;s inside.</li>
        <li>Sets need at least 8 complete cards; notes need at least 250 words.</li>
      </ul>

      <h3>The check before it goes live</h3>
      <p>
        Every set and note is checked before anyone else can see it. The check makes sure it
        follows this policy: it&rsquo;s original, appropriate, readable, not already on Explore,
        and its title and subject match. If it doesn&rsquo;t pass, it stays private and you&rsquo;re
        told what to fix. The check is automatic and can occasionally get things wrong. If you
        think it made a mistake, email us.
      </p>

      <h3>Sharing is permanent</h3>
      <ul>
        <li>Once something is shared, <strong>you can&rsquo;t make it private again or take it down</strong>. Other students may already have saved a copy.</li>
        <li>Its title, subject, and contents are <strong>frozen exactly as they were shared</strong>, so what people found is what they get.</li>
        <li>You&rsquo;re asked to confirm this every time before anything is shared, so please read your work over first.</li>
        <li>If you shared something by mistake that contains personal information, email us and we&rsquo;ll remove it.</li>
      </ul>

      <h3>What you&rsquo;re agreeing to</h3>
      <ul>
        <li>You confirm the material is your own work and that you have the right to share it.</li>
        <li>You still own what you made. By sharing it, you let F-Minus show it in Explore and let other F-Minus students view it and save a copy to their own account for studying.</li>
        <li>Your first name is shown next to what you share, along with your sharer pin.</li>
      </ul>

      <h3>Unlocking Explore and pins</h3>
      <ul>
        <li>Explore is &ldquo;share to see&rdquo;: every <strong>4</strong> sets or notes you get approved unlock Explore for <strong>30 days</strong>, and more approvals add more time.</li>
        <li>Your sharer pin grows with how much you&rsquo;ve shared: Bronze at 5, Silver at 10, Gold at 20, Platinum at 30, Ruby at 50, Emerald at 70, and Legend at 100.</li>
        <li>Only approved, original material counts. Trying to game the system, such as sharing copies, filler, or other people&rsquo;s work, can lead to items being removed and your sharing being restricted.</li>
      </ul>

      <h2 id="viewers">For viewers</h2>

      <h3>Using what others share</h3>
      <ul>
        <li>Shared sets and notes are for your <strong>own personal studying</strong> inside F-Minus. You can view them, save a copy to your Library or Notes, and study from them.</li>
        <li><strong>Don&rsquo;t re-share someone else&rsquo;s work</strong> as your own, in Explore or anywhere else. Copies of existing items won&rsquo;t pass the check.</li>
        <li><strong>Don&rsquo;t copy it outside F-Minus</strong>: no posting it on other sites, selling it, or handing it out in bulk.</li>
        <li><strong>Don&rsquo;t hand it in</strong> as your own homework, essay, or assignment. Use it to learn, not to cheat.</li>
      </ul>

      <h3>Check what you read</h3>
      <p>
        Everything in Explore is made by students. It&rsquo;s checked for quality, but it can
        still contain mistakes. Double-check anything important against your class materials,
        especially before a test.
      </p>

      <h3>Reporting</h3>
      <p>
        If something breaks these rules (it&rsquo;s copied, inappropriate, has personal
        information, or is wrong on purpose), press <strong>Report</strong> on it. Once a few
        students report the same item, it&rsquo;s hidden for everyone while we look at it. Please
        don&rsquo;t report things just because you disagree with them or don&rsquo;t like the
        person who shared them.
      </p>

      <h2>What we do when rules are broken</h2>
      <ul>
        <li>We may remove any shared item that breaks this policy, even though sharers can&rsquo;t take items down themselves.</li>
        <li>Repeated or serious problems, like copied material, cheating material, harassment, or personal information, can lead to losing the ability to share or use Explore, or to account suspension.</li>
        <li>If you believe something on Explore is your copyrighted work or was shared without permission, email us with a link to it and we&rsquo;ll review it quickly.</li>
      </ul>

      <h2>Changes to this policy</h2>
      <p>
        If we update this policy, we&rsquo;ll change the &ldquo;Last updated&rdquo; date above.
        Continuing to share or use Explore after a change means you accept the updated policy.
      </p>

      <h2>Contact</h2>
      <p>
        Questions, mistakes, or removal requests? Email us at{" "}
        <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>.
      </p>

      <p className="legal-note">
        This policy is written in plain language to be genuinely understandable. It is not legal
        advice.
      </p>
    </LegalPage>
  );
}
