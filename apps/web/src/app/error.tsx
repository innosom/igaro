'use client';

import { BrandLogo, PatternBand, btnBase, btnKind } from '@/components/ui';

/** Error page for unexpected failures (stacked logo). It never shows error details, which could contain private data. */
export default function ErrorPage({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <main className="mx-auto flex min-h-screen w-full max-w-md flex-col items-center justify-center px-4 py-8 text-center">
      <BrandLogo variant="stacked" className="h-32 w-auto" />
      <h1 className="mt-6 text-ink">Something went wrong</h1>
      <p className="mt-2 text-base text-ink">We could not show this page. Try again in a moment.</p>
      <button type="button" onClick={reset} className={`${btnBase} ${btnKind.primary} mt-6`}>
        Try again
      </button>
      <PatternBand className="mt-8 h-16" />
    </main>
  );
}
