import Link from 'next/link';
import { LegalLinks } from './legal-links';
import { Markdown } from './markdown';
import { ThemeSwitch } from './theme';
import { BrandLogo, linkClass } from './ui';

/**
 * Public legal page body: iGARO header, the Markdown text, iGARO footer. Readable at 375 px in both themes (colours come
 * from the theme tokens). The page wraps it in ThemeScope.
 */
export function LegalPage({ source }: { source: string }) {
  return (
    <div className="mx-auto flex min-h-screen w-full max-w-2xl flex-col px-4">
      <header className="flex items-center justify-between border-b border-line py-4">
        <Link href="/" aria-label="iGARO home" className="inline-flex min-h-11 items-center">
          <BrandLogo variant="auto" className="h-9 w-auto" />
        </Link>
        <ThemeSwitch className="min-h-11 min-w-11 justify-center text-ink" />
      </header>
      <main className="flex-1 py-6">
        <Markdown source={source} />
      </main>
      <footer className="border-t border-line py-4 text-sm text-ink">
        <LegalLinks withDevelopers />
        <p className="min-h-11 py-2.5">
          <Link href="/login" className={linkClass}>
            Back to sign in
          </Link>
        </p>
      </footer>
    </div>
  );
}
