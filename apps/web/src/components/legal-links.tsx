/**
 * Links to /privacy and /terms for page footers. Plain anchors (no JavaScript needed). Each link is at least 44 px tall so
 * it is easy to tap on a phone. `className` sets the text colour for the surface it sits on.
 */
export const LEGAL_HREFS = { privacy: '/privacy', terms: '/terms' } as const;

export function LegalLinks({ className = '' }: { className?: string }) {
  return (
    <nav aria-label="Legal" className={`flex flex-wrap items-center gap-x-4 ${className}`}>
      <a href={LEGAL_HREFS.privacy} className="inline-flex min-h-11 items-center underline underline-offset-2">
        Privacy
      </a>
      <a href={LEGAL_HREFS.terms} className="inline-flex min-h-11 items-center underline underline-offset-2">
        Terms
      </a>
    </nav>
  );
}
