// The committed font bundle (T-146, ADR 0052): every file the loader can ask for exists, is a woff2 under the loader's
// limit, matches the SHA-256 in packages/card-design/fonts/README.md, and has a licence next to it. No network, no Chrome.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { FONT_IDS } from '@igaro/card-design';
import { createFontLoader, defaultFontDir, FONT_SUBSETS } from './card-fonts.js';

const dir = defaultFontDir();
const readme = readFileSync(join(dir, 'README.md'), 'utf8');
const listed = new Map<string, { bytes: number; sha: string }>();
for (const m of readme.matchAll(/^\| `([^`]+\.woff2)` \| (\d+) \| `([0-9a-f]{64})` \|$/gm)) listed.set(m[1]!, { bytes: Number(m[2]), sha: m[3]! });

const files = FONT_IDS.flatMap((id) =>
  FONT_SUBSETS[id].flatMap((subset) => ([400, 700] as const).map((w) => `${id}/${id}-${subset}-${w}.woff2`)),
);

describe('bundled card fonts', () => {
  it('the default directory is the repository bundle (the production image copies the whole /repo, so the layout is the same)', () => {
    expect(resolve(dir)).toBe(resolve(fileURLToPath(new URL('../../../packages/card-design/fonts', import.meta.url))));
    expect(existsSync(join(dir, 'README.md'))).toBe(true);
  });

  it('the README lists exactly the files the loader can ask for', () => {
    expect([...listed.keys()].sort()).toEqual([...files].sort());
    expect(files).toHaveLength(44);
  });

  it.each(files)('%s: woff2, small enough, hash as documented', (f) => {
    const bytes = readFileSync(join(dir, f));
    expect(bytes.toString('latin1', 0, 4)).toBe('wOF2');
    expect(bytes.length).toBeLessThanOrEqual(1024 * 1024);
    expect(statSync(join(dir, f)).size).toBe(listed.get(f)!.bytes);
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(listed.get(f)!.sha);
  });

  it.each([...FONT_IDS])('%s has a licence file (OFL-1.1)', (id) => {
    expect(readFileSync(join(dir, id, 'LICENSE'), 'utf8')).toMatch(/SIL OPEN FONT LICENSE Version 1\.1/i);
  });

  it('with the bundle no file is reported missing, for every family and for the script fallback', () => {
    const missing: string[] = [];
    const css = createFontLoader({ onMissing: (f) => missing.push(f) }).css(FONT_IDS, true);
    expect(missing).toEqual([]);
    expect((css.match(/@font-face/g) ?? []).length).toBe(files.length);
  });

  it('Amiri has no latin-ext subset (Ł, Ş fall back to Noto Sans, ADR 0052)', () => {
    expect(FONT_SUBSETS.amiri).toEqual(['latin', 'arabic']);
  });
});
