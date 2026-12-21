/**
 * Links to /privacy and /terms for page footers. Plain anchors (no JavaScript needed). Each link is at least 44 px tall so
 * it is easy to tap on a phone. `className` sets the text colour for the surface it sits on.
 * `withDevelopers` adds the links to the public developer page (T-116) and the continuity page (T-124): public page footers
 * set it, the dashboard does not.
 */
export const LEGAL_HREFS = { privacy: '/privacy', terms: '/terms', developers: '/developers', continuity: '/continuity' } as const;

const LINK = 'inline-flex min-h-11 items-center underline underline-offset-2';

export function LegalLinks({ className = '', withDevelopers = false }: { className?: string; withDevelopers?: boolean }) {
  return (
    <nav aria-label={withDevelopers ? 'Footer' : 'Legal'} className={`flex flex-wrap items-center gap-x-4 ${className}`}>
      <a href={LEGAL_HREFS.privacy} className={LINK}>
        Privacy
      </a>
      <a href={LEGAL_HREFS.terms} className={LINK}>
        Terms
      </a>
      {withDevelopers && (
        <a href={LEGAL_HREFS.developers} className={LINK}>
          Developers
        </a>
      )}
      {withDevelopers && (
        <a href={LEGAL_HREFS.continuity} className={LINK}>
          Continuity
        </a>
      )}
    </nav>
  );
}
