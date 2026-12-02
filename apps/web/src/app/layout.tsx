import type { Metadata, Viewport } from 'next';
import localFont from 'next/font/local';
import { connection } from 'next/server';
import './globals.css';

// iGARO brand v1.0 fonts (SIL OFL; licence files sit next to the font files in src/fonts). They are bundled at build
// time and served from our own origin (/_next/static/media). There is no request to Google, so the CSP
// (font-src 'self') is unchanged. Arial is the fallback, as the brand kit asks.
const urbanist = localFont({
  src: [
    { path: '../fonts/Urbanist/Urbanist-Medium.ttf', weight: '500', style: 'normal' },
    { path: '../fonts/Urbanist/Urbanist-SemiBold.ttf', weight: '600', style: 'normal' },
    { path: '../fonts/Urbanist/Urbanist-Bold.ttf', weight: '700', style: 'normal' },
    { path: '../fonts/Urbanist/Urbanist-ExtraBold.ttf', weight: '800', style: 'normal' },
  ],
  variable: '--font-urbanist',
  display: 'swap',
  fallback: ['Arial', 'sans-serif'],
});

const inter = localFont({
  src: [
    { path: '../fonts/Inter/Inter-Regular.ttf', weight: '400', style: 'normal' },
    { path: '../fonts/Inter/Inter-Medium.ttf', weight: '500', style: 'normal' },
    { path: '../fonts/Inter/Inter-SemiBold.ttf', weight: '600', style: 'normal' },
    { path: '../fonts/Inter/Inter-Bold.ttf', weight: '700', style: 'normal' },
  ],
  variable: '--font-inter',
  display: 'swap',
  fallback: ['Arial', 'sans-serif'],
});

/** One generic title and description for every link preview. It never includes holder or credential data. */
const PREVIEW_TITLE = 'iGARO';
const PREVIEW_DESCRIPTION = 'iGARO: credentials anyone can trust, in one scan.';
const OG_IMAGE = '/igaro-og-link-preview-1200x630.png';

/** A malformed PUBLIC_WEB_URL must not break every page; fall back to the local default. */
function metadataBaseUrl(): URL {
  try {
    return new URL(process.env.PUBLIC_WEB_URL ?? 'http://localhost:3000');
  } catch {
    return new URL('http://localhost:3000');
  }
}

export const metadata: Metadata = {
  metadataBase: metadataBaseUrl(),
  title: { default: 'iGARO', template: '%s | iGARO' },
  description: PREVIEW_DESCRIPTION,
  robots: { index: false, follow: false },
  referrer: 'no-referrer',
  // The kit's head-snippet (docs/brand/v1.0/02-app-icons-favicons), served from public/.
  icons: {
    icon: [
      { url: '/favicon.ico', sizes: 'any' },
      { url: '/favicon.svg', type: 'image/svg+xml' },
    ],
    apple: '/apple-touch-icon.png',
  },
  manifest: '/site.webmanifest',
  openGraph: {
    type: 'website',
    siteName: 'iGARO',
    title: PREVIEW_TITLE,
    description: PREVIEW_DESCRIPTION,
    images: [{ url: OG_IMAGE, width: 1200, height: 630, alt: 'iGARO' }],
  },
  twitter: {
    card: 'summary_large_image',
    title: PREVIEW_TITLE,
    description: PREVIEW_DESCRIPTION,
    images: [OG_IMAGE],
  },
};

export const viewport: Viewport = { width: 'device-width', initialScale: 1, themeColor: '#17181C' };

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  // Render per request so Next can apply the nonce from the CSP set in src/proxy.ts.
  await connection();
  return (
    <html lang="en" className={`${urbanist.variable} ${inter.variable}`}>
      <body className="min-h-screen antialiased">{children}</body>
    </html>
  );
}
