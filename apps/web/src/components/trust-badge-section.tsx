import { Card } from './dash';
import { btnBase, btnKind } from './ui';

/**
 * "Credentials secured by iGARO" trust badge (brand kit 06-badges, light and dark) for the institution's own website.
 * Static files from our own origin: nothing is loaded from elsewhere and nothing is tracked. The institution downloads
 * the file and hosts it on its own site.
 */
export const TRUST_BADGES = [
  { id: 'light', title: 'Light badge', use: 'For white or light pages.', width: 279.48, height: 80, previewClass: 'bg-white' },
  { id: 'dark', title: 'Dark badge', use: 'For dark or Ink pages.', width: 279.48, height: 80, previewClass: 'bg-igaro-ink' },
] as const;

export function TrustBadgeSection() {
  return (
    <section aria-labelledby="trust-badge-h" className="mt-8">
      <Card>
        <h2 id="trust-badge-h" className="mb-1 text-lg font-semibold text-ink">
          Trust badge for your website
        </h2>
        <p className="mb-4 max-w-3xl text-sm text-muted">
          Show visitors that your credentials can be checked in one scan. Download the file and host it on your own site, for
          example in the footer or on the page that explains your certificates. It is a plain image: it does not load anything
          from iGARO and does not track your visitors. Keep it at its original proportions and do not recolour it.
        </p>
        <ul className="grid gap-4 sm:grid-cols-2">
          {TRUST_BADGES.map((b) => (
            <li key={b.id} className="rounded-lg border border-line p-3">
              <p className="mb-2 text-sm font-semibold text-ink">
                {b.title} <span className="font-normal text-muted">{b.use}</span>
              </p>
              <div className={`flex justify-center rounded-md border border-line p-4 ${b.previewClass}`}>
                <img
                  src={`/brand/trust/trust-badge-${b.id}.svg`}
                  alt="Credentials secured by iGARO"
                  width={b.width}
                  height={b.height}
                  className="h-16 w-auto max-w-full"
                />
              </div>
              <p className="mt-3 flex flex-wrap gap-2">
                <a
                  className={`${btnBase} ${btnKind.secondary}`}
                  href={`/brand/trust/trust-badge-${b.id}.svg`}
                  download={`igaro-trust-badge-${b.id}.svg`}
                >
                  Download SVG<span className="sr-only"> ({b.title.toLowerCase()})</span>
                </a>
                <a
                  className={`${btnBase} ${btnKind.secondary}`}
                  href={`/brand/trust/trust-badge-${b.id}.png`}
                  download={`igaro-trust-badge-${b.id}.png`}
                >
                  Download PNG<span className="sr-only"> ({b.title.toLowerCase()})</span>
                </a>
              </p>
            </li>
          ))}
        </ul>
      </Card>
    </section>
  );
}
