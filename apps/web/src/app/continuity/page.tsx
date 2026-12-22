import type { Metadata } from 'next';
import { cookies } from 'next/headers';
import process from 'node:process';
import { linkClass } from '@/components/ui';
import { BrandLogo } from '@/components/ui';
import { LegalLinks } from '@/components/legal-links';
import { ThemeProvider } from '@/components/theme';
import { THEME_COOKIE, parseTheme } from '@/lib/theme';
import {
  CHECK_COMMAND,
  CHECK_INTRO,
  CHECK_POINTS,
  CONTINUITY_DOC_HREF,
  CONTINUITY_FOLDER_HREF,
  CONTINUITY_INTRO,
  CONTINUITY_PROMISES,
  continuityYears,
} from '@/lib/continuity';
import { VERIFY_CLI_HREF } from '@/lib/developers';

// Fixed public text: no API, no data. Reads the theme cookie so light and dark match the visitor's choice, and the
// CONTINUITY_KEY_YEARS setting on every request (so changing it needs no rebuild).
export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Continuity',
  referrer: 'no-referrer',
};

export default async function ContinuityPage() {
  const theme = parseTheme((await cookies()).get(THEME_COOKIE)?.value);
  const years = continuityYears(process.env.CONTINUITY_KEY_YEARS);
  const link = `${linkClass} inline-flex min-h-11 items-center`;
  return (
    <ThemeProvider initial={theme}>
      <div className="min-h-screen bg-page text-ink">
        <header className="border-b-4 border-[#F5A524] bg-[#17181C] px-4 py-3 text-white">
          <div className="mx-auto flex w-full max-w-2xl items-center gap-3">
            <a href="/" aria-label="iGARO home" className="inline-flex min-h-11 items-center">
              <img src="/brand/logo/igaro-horizontal-reversed.svg" alt="iGARO" width={424} height={100} className="h-7 w-auto" />
            </a>
            <p className="text-sm font-semibold tracking-widest">Continuity</p>
          </div>
        </header>
        <main data-continuity-page className="mx-auto w-full max-w-2xl px-4 pb-10 pt-6">
          <h1 className="break-words text-3xl font-extrabold">If iGARO stops, your credentials can still be checked</h1>
          <p className="mt-3 text-base">{CONTINUITY_INTRO}</p>

          <section aria-labelledby="promises" className="mt-8">
            <h2 id="promises" className="text-xl font-bold">
              Our three promises
            </h2>
            <ol className="mt-2 space-y-2">
              {CONTINUITY_PROMISES.map((p, i) => (
                <li key={p.id} data-promise={p.id} className="rounded-lg border border-line bg-panel p-3">
                  <h3 className="break-words text-lg font-bold">
                    {i + 1}. {p.title}
                  </h3>
                  <p className="mt-1 text-base">{p.text(years)}</p>
                </li>
              ))}
            </ol>
            <p className="mt-2 text-sm">
              Keys stay public for at least <strong data-continuity-years>{years}</strong> years. This is a promise about what we
              will do if iGARO stops or an institution leaves.
            </p>
          </section>

          <section aria-labelledby="check" data-continuity-check className="mt-8">
            <h2 id="check" className="text-xl font-bold">
              How to check after iGARO is gone
            </h2>
            <p className="mt-2 text-base">{CHECK_INTRO}</p>
            <pre
              aria-label="Check command"
              tabIndex={0}
              className="mt-2 max-w-full overflow-x-auto whitespace-pre rounded-lg border border-line bg-panel p-3 font-mono text-sm text-ink"
            >
              {CHECK_COMMAND}
            </pre>
            <ul className="mt-2 list-disc space-y-2 pl-6 text-base">
              {CHECK_POINTS.map((t) => (
                <li key={t} className="break-words">
                  {t}
                </li>
              ))}
            </ul>
          </section>

          <section aria-labelledby="more" className="mt-8">
            <h2 id="more" className="text-xl font-bold">
              Find the files
            </h2>
            <ul className="mt-2 space-y-1 text-base">
              <li>
                <a className={link} href={CONTINUITY_FOLDER_HREF} rel="noreferrer">
                  Public archive folder (keys and fingerprints; published before any institution leaves)
                </a>
              </li>
              <li>
                <a className={link} href={VERIFY_CLI_HREF} rel="noreferrer">
                  The open-source verify tool
                </a>
              </li>
              <li>
                <a className={link} href={CONTINUITY_DOC_HREF} rel="noreferrer">
                  Full details
                </a>
              </li>
              <li>
                <a className={link} href="/developers#snapshot">
                  For developers: options and exit codes
                </a>
              </li>
            </ul>
          </section>
        </main>
        <footer className="mx-auto w-full max-w-2xl border-t border-line px-4 py-4 text-sm">
          <BrandLogo variant="auto" className="mb-2 h-6 w-auto" />
          <LegalLinks withDevelopers />
        </footer>
      </div>
    </ThemeProvider>
  );
}
