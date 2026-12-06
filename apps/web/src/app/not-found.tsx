import type { Metadata } from 'next';
import Link from 'next/link';
import { BrandLogo, PatternBand, btnBase, btnKind } from '@/components/ui';

export const metadata: Metadata = { title: 'Page not found', robots: { index: false, follow: false } };

/** 404 page (the kit's stacked logo for a square space). A credential that does not exist is a NOT FOUND result on /v, not this page. */
export default function NotFound() {
  return (
    <main className="mx-auto flex min-h-screen w-full max-w-md flex-col items-center justify-center px-4 py-8 text-center">
      <BrandLogo variant="stacked" className="h-32 w-auto" />
      <h1 className="mt-6 text-ink">Page not found</h1>
      <p className="mt-2 text-base text-ink">This address does not lead anywhere. Check the link, or go back to the start.</p>
      <Link href="/" className={`${btnBase} ${btnKind.primary} mt-6`}>
        Go to the start
      </Link>
      <PatternBand className="mt-8 h-16" />
    </main>
  );
}
