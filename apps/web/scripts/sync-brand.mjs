// Copies the owner's brand assets from docs/brand (the source of truth) into the app so they are served
// from our own origin. Run: node scripts/sync-brand.mjs. Outputs are committed; `--check` fails on drift.
import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import process from 'node:process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const brand = resolve(root, '../../docs/brand');
const targets = [
  ['igaro-logo.png', 'public/igaro-logo.png'],
  ['igaro-icon.png', 'public/igaro-icon.png'],
  ['igaro-icon-512.png', 'public/igaro-icon-512.png'],
  // App Router file conventions: /icon.png (favicon) and /apple-icon.png.
  ['igaro-icon-512.png', 'src/app/icon.png'],
  ['igaro-icon-512.png', 'src/app/apple-icon.png'],
];
const check = process.argv.includes('--check');
let drift = false;
for (const [from, to] of targets) {
  const src = resolve(brand, from);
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
  process.stderr.write('Brand assets differ from docs/brand. Run: node apps/web/scripts/sync-brand.mjs\n');
  process.exit(1);
}
