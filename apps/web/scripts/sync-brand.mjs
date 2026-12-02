// Copies the owner's brand kit (docs/brand/v1.0, the source of truth) into the app so every asset is served from our
// own origin. Run: node scripts/sync-brand.mjs. Outputs are committed; `--check` fails on drift.
import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import process from 'node:process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const kit = resolve(root, '../../docs/brand/v1.0');

const favicons = [
  'apple-touch-icon.png',
  'favicon-32x32.png',
  'favicon-16x16.png',
  'site.webmanifest',
  'maskable-icon-512x512.png',
  'android-chrome-192x192.png',
  'android-chrome-512x512.png',
  'favicon.svg',
  'favicon.ico',
  'app-icon-1024.png',
];
const logos = [
  ['horizontal', 'igaro-horizontal-on-amber'],
  ['horizontal', 'igaro-horizontal-full-colour'],
  ['horizontal', 'igaro-horizontal-reversed'],
  ['symbol', 'igaro-symbol-on-amber'],
  ['symbol', 'igaro-symbol-small-size'],
  ['symbol', 'igaro-symbol-full-colour'],
  ['wordmark', 'igaro-wordmark-full-colour'],
  ['wordmark', 'igaro-wordmark-reversed'],
];
const fonts = [
  ...['Medium', 'SemiBold', 'Bold', 'ExtraBold'].map((w) => `Urbanist/Urbanist-${w}.ttf`),
  ...['Regular', 'Medium', 'SemiBold', 'Bold'].map((w) => `Inter/Inter-${w}.ttf`),
  'Urbanist/OFL-LICENSE.txt',
  'Inter/OFL-LICENSE.txt',
];

// [path inside docs/brand/v1.0, path inside apps/web]
const targets = [
  ...favicons.map((f) => [`02-app-icons-favicons/${f}`, `public/${f}`]),
  ['03-social/igaro-og-link-preview-1200x630.png', 'public/igaro-og-link-preview-1200x630.png'],
  ...logos.map(([d, f]) => [`01-logo/${d}/svg/${f}.svg`, `public/brand/logo/${f}.svg`]),
  ...fonts.map((f) => [`09-fonts/${f}`, `src/fonts/${f}`]),
];

const check = process.argv.includes('--check');
let drift = false;
for (const [from, to] of targets) {
  const src = resolve(kit, from);
  const dst = resolve(root, to);
  if (check) {
    try {
      if (!readFileSync(src).equals(readFileSync(dst))) drift = true;
    } catch {
      drift = true;
    }
    continue;
  }
  mkdirSync(dirname(dst), { recursive: true });
  copyFileSync(src, dst);
}
if (drift) {
  process.stderr.write('Brand assets differ from docs/brand/v1.0. Run: node apps/web/scripts/sync-brand.mjs\n');
  process.exit(1);
}
