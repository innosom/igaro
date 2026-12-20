import type { Metadata } from 'next';
import { cookies } from 'next/headers';
import { VerifiedByIgaro } from '@/components/ui';
import { ThemeProvider } from '@/components/theme';
import { SAFE_LINES } from '@/lib/safety';
import { THEME_COOKIE, parseTheme } from '@/lib/theme';

// T-119: fixed public text, no API and no data. Reads the theme cookie only so light and dark match the visitor's choice.
export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'How to check safely',
  robots: { index: false, follow: false, nocache: true },
  referrer: 'no-referrer',
};

export default async function VerifySafelyPage() {
  const theme = parseTheme((await cookies()).get(THEME_COOKIE)?.value);
  return (
    <ThemeProvider initial={theme}>
      <div className="min-h-screen bg-page text-ink">
        <header className="border-b-4 border-[#F5A524] bg-[#17181C] px-4 py-3 text-white">
          <div className="mx-auto flex w-full max-w-xl items-center gap-3">
            <a href="/" aria-label="iGARO home" className="inline-flex min-h-11 items-center">
              <img src="/brand/logo/igaro-horizontal-reversed.svg" alt="iGARO" width={424} height={100} className="h-7 w-auto" />
            </a>
            <p className="text-sm font-semibold tracking-widest">Credential check</p>
          </div>
        </header>
        <main data-verify-safely className="mx-auto w-full max-w-xl px-4 pb-10 pt-6">
          <h1 className="break-words text-3xl font-extrabold">How to check safely</h1>
          <ol className="mt-4 list-decimal space-y-3 pl-5 text-lg">
            {SAFE_LINES.map((l) => (
              <li key={l}>{l}</li>
            ))}
          </ol>
          <VerifiedByIgaro />
        </main>
      </div>
    </ThemeProvider>
  );
}
