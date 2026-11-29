import type { Metadata, Viewport } from 'next';
import localFont from 'next/font/local';
import { connection } from 'next/server';
import './globals.css';

// Montserrat (SIL OFL) is bundled from the installed @fontsource package at build time and served from our
// own origin (/_next/static/media). There is no request to Google, so the CSP (font-src 'self') is unchanged.
const montserrat = localFont({
  src: [
    { path: '../../node_modules/@fontsource/montserrat/files/montserrat-latin-400-normal.woff2', weight: '400', style: 'normal' },
    { path: '../../node_modules/@fontsource/montserrat/files/montserrat-latin-600-normal.woff2', weight: '600', style: 'normal' },
    { path: '../../node_modules/@fontsource/montserrat/files/montserrat-latin-700-normal.woff2', weight: '700', style: 'normal' },
  ],
  variable: '--font-montserrat',
  display: 'swap',
  fallback: ['system-ui', 'Segoe UI', 'Arial', 'sans-serif'],
});

export const metadata: Metadata = {
  title: { default: 'iGARO', template: '%s | iGARO' },
  robots: { index: false, follow: false },
  referrer: 'no-referrer',
  // /icon.png and /apple-icon.png come from the app/ file conventions (the iGARO mark).
};

export const viewport: Viewport = { width: 'device-width', initialScale: 1 };

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  // Render per request so Next can apply the nonce from the CSP set in src/proxy.ts.
  await connection();
  return (
    <html lang="en" className={montserrat.variable}>
      <body className="min-h-screen antialiased">{children}</body>
    </html>
  );
}
