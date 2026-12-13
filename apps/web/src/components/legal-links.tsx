/**
 * Links to /privacy and /terms for page footers. Plain anchors (no JavaScript needed). Each link is at least 44 px tall so
 * it is easy to tap on a phone. `className` sets the text colour for the surface it sits on.
 * `withDevelopers` adds the link to the public developer page (T-116): public page footers set it, the dashboard does not.
 */
export const LEGAL_HREFS = { privacy: '/privacy', terms: '/terms', developers: '/developers' } as const;

export function LegalLinks({ className = '', withDevelopers = false }: { className?: string; withDevelopers?: boolean }) {
  return (
    <nav aria-label={withDevelopers ? 'Footer' : 'Legal'} className={`flex flex-wrap items-center gap-x-4 ${className}`}>
      <a href={LEGAL_HREFS.privacy} className="inline-flex min-h-11 items-center underline underline-offset-2">
        Privacy
      </a>
      <a href={LEGAL_HREFS.terms} className="inline-flex min-h-11 items-center underline underline-offset-2">
        Terms
      </a>
      {withDevelopers && (
        <a href={LEGAL_HREFS.developers} className="inline-flex min-h-11 items-center underline underline-offset-2">
          Developers
        </a>
      )}
    </nav>
  );
}
