import type { Metadata } from 'next';
import { cookies, headers } from 'next/headers';
import { notFound } from 'next/navigation';
import process from 'node:process';
import { AlertTriangle, CheckCircle2, Clock, XOctagon } from 'lucide-react';
import { BrandLogo, linkClass } from '@/components/ui';
import { LegalLinks } from '@/components/legal-links';
import { ThemeProvider } from '@/components/theme';
import { THEME_COOKIE, parseTheme } from '@/lib/theme';
import {
  ISSUER_NEUTRAL_LINE,
  ISSUER_STATUS_COPY,
  ISSUER_UNAVAILABLE_TEXT,
  KEY_STATUS_COPY,
  fetchIssuer,
  rateLimitedText,
  type IssuerData,
  type IssuerKey,
  type KeyStatus,
} from '@/lib/issuer';
import { formatDate, visitorIp } from '@/lib/verify';

// Server-rendered per request, never cached (ADR 0073 D6). Fixed copy and fixed status colours: never themed (D9).
export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'About this issuer',
  robots: { index: false, follow: false, nocache: true },
  referrer: 'no-referrer',
};

export default async function IssuerPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const h = await headers();
  // Read here (not via ThemeScope): the first HTML carries the right palette, in one async step.
  const theme = parseTheme((await cookies()).get(THEME_COOKIE)?.value);
  const clientIp = visitorIp(h.get('x-forwarded-for'), process.env.WEB_TRUST_PROXY_HOPS);
  const outcome = await fetchIssuer(slug, { apiUrl: process.env.API_URL, clientIp });

  if (outcome.kind === 'not-found') notFound();

  return (
    <ThemeProvider initial={theme}>
      <div className="min-h-screen bg-page text-ink">
        <header className="border-b-4 border-[#F5A524] bg-[#17181C] px-4 py-3 text-white">
          <div className="mx-auto flex w-full max-w-2xl items-center gap-3">
            <img src="/brand/logo/igaro-horizontal-reversed.svg" alt="iGARO" width={424} height={100} className="h-7 w-auto" />
            <p className="text-sm font-semibold tracking-widest">Issuer</p>
          </div>
        </header>
        <main data-issuer-page className="mx-auto w-full max-w-2xl px-4 pb-10 pt-6">
          {outcome.kind === 'rate-limited' && (
            <p role="alert" data-issuer-error="429" className="rounded-lg border-2 border-line-strong bg-panel p-4 text-base">
              {rateLimitedText(outcome.retryAfter)}
            </p>
          )}
          {outcome.kind === 'unavailable' && (
            <p role="alert" data-issuer-error="503" className="rounded-lg border-2 border-line-strong bg-panel p-4 text-base">
              {ISSUER_UNAVAILABLE_TEXT}
            </p>
          )}
          {outcome.kind === 'ok' && <Issuer d={outcome.data} />}
          <p className="mt-8 text-sm">{ISSUER_NEUTRAL_LINE}</p>
        </main>
        <footer className="mx-auto w-full max-w-2xl border-t border-line px-4 py-4 text-sm">
          <BrandLogo variant="auto" className="mb-2 h-6 w-auto" />
          <LegalLinks withDevelopers />
        </footer>
      </div>
    </ThemeProvider>
  );
}

/** A fixed-colour pill: white fill and Ink text in light and dark, coloured border and icon, and the word as text. */
function Pill({ tone, children }: { tone: 'ok' | 'warn' | 'bad' | 'muted'; children: React.ReactNode }) {
  const border = { ok: 'border-status-verified', warn: 'border-status-suspended', bad: 'border-status-revoked', muted: 'border-status-expired' }[tone];
  const icon = { ok: CheckCircle2, warn: Clock, bad: XOctagon, muted: AlertTriangle }[tone];
  const Icon = icon;
  return (
    <span
      data-pill={tone}
      className={`inline-flex min-h-8 items-center gap-1.5 rounded-full border-2 bg-white px-3 py-1 text-sm font-bold text-igaro-ink ${border}`}
    >
      <Icon size={16} aria-hidden="true" focusable="false" />
      {children}
    </span>
  );
}

const keyTone = (s: KeyStatus) => (s === 'ACTIVE' ? 'ok' : s === 'COMPROMISED' ? 'bad' : 'muted');

function Issuer({ d }: { d: IssuerData }) {
  const status = ISSUER_STATUS_COPY[d.status];
  return (
    <>
      <h1 className="break-words text-3xl font-extrabold">
        <bdi>{d.name}</bdi>
      </h1>
      {d.onIgaroSince && <p className="mt-1 text-base">On iGARO since {formatDate(d.onIgaroSince)}</p>}
      <section aria-label="Standing" className="mt-4 rounded-lg border border-line bg-panel p-4">
        <Pill tone={d.status === 'ACTIVE' ? 'ok' : 'warn'}>{status.word}</Pill>
        <p className="mt-2 text-base">{status.text}</p>
      </section>

      <section aria-labelledby="keys-h" className="mt-6">
        <h2 id="keys-h" className="text-xl font-bold">
          Signing keys
        </h2>
        {d.keys.length === 0 ? (
          <p className="mt-2 text-base">No signing keys are listed.</p>
        ) : (
          <>
            <table data-keys-table className="mt-2 hidden w-full border-collapse text-left text-sm sm:table">
              <thead>
                <tr className="border-b-2 border-line-strong">
                  <th scope="col" className="py-2 pr-3">Key ID</th>
                  <th scope="col" className="py-2 pr-3">Status</th>
                  <th scope="col" className="py-2 pr-3">Created</th>
                  <th scope="col" className="py-2">Retired</th>
                </tr>
              </thead>
              <tbody>
                {d.keys.map((k) => (
                  <tr key={k.kid} className="border-b border-line align-top">
                    <td className="break-all py-2 pr-3 font-mono">{k.kid}</td>
                    <td className="py-2 pr-3">
                      <KeyStatusCell k={k} />
                    </td>
                    <td className="py-2 pr-3">{formatDate(k.createdAt) ?? '-'}</td>
                    <td className="py-2">{formatDate(k.retiredAt) ?? '-'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <ul data-keys-cards className="mt-2 space-y-3 sm:hidden">
              {d.keys.map((k) => (
                <li key={k.kid} className="rounded-lg border border-line bg-panel p-3">
                  <p className="break-all font-mono text-sm">{k.kid}</p>
                  <div className="mt-2">
                    <KeyStatusCell k={k} />
                  </div>
                  <p className="mt-2 text-sm">Created: {formatDate(k.createdAt) ?? '-'}</p>
                  <p className="text-sm">Retired: {formatDate(k.retiredAt) ?? '-'}</p>
                </li>
              ))}
            </ul>
          </>
        )}
      </section>

      <section aria-labelledby="check-h" className="mt-6">
        <h2 id="check-h" className="text-xl font-bold">
          Check it yourself
        </h2>
        <p className="mt-2 text-base">
          <a className={`${linkClass} inline-flex min-h-11 items-center`} href={'/i/' + d.slug + '/keys.json'}>
            Public keys (keys.json)
          </a>
        </p>
        <p className="text-sm">
          Holders keep their own signed credential file and can share it for an offline check. The open-source verifier
          checks that file against these keys and makes no iGARO API calls:{' '}
          <code className="break-all font-mono">igaro-verify credential.json --keys keys.json</code>
        </p>
      </section>
    </>
  );
}

function KeyStatusCell({ k }: { k: IssuerKey }) {
  const c = KEY_STATUS_COPY[k.status];
  return (
    <>
      <Pill tone={keyTone(k.status)}>{c.word}</Pill>
      {k.status !== 'ACTIVE' && <p className="mt-1 text-sm">{c.text}</p>}
    </>
  );
}
