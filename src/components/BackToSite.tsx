"use client";

// "← Back to site" on the legal/info pages. A plain full-page link (not client-side routing),
// so it always works — even right after a deploy, when the open page's old scripts can't load
// the app's new ones. If you came here from inside F-Minus, it takes you back to where you were.
export default function BackToSite({ className }: { className?: string }) {
  return (
    // eslint-disable-next-line @next/next/no-html-link-for-pages -- a full page load on purpose (see above)
    <a
      href="/"
      className={className}
      onClick={(e) => {
        try {
          const ref = document.referrer ? new URL(document.referrer) : null;
          if (ref && ref.origin === window.location.origin && ref.pathname === "/" && window.history.length > 1) {
            e.preventDefault();
            window.history.back();
          }
        } catch {
          /* fall through to the normal link */
        }
      }}
    >
      ← Back to site
    </a>
  );
}
