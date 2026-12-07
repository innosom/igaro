// T-098: every theme switch x OS scheme combination keeps pills readable; no media-query-only dark styling in components.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { contrastRatio } from '@/lib/verify';

const src = __dirname;
const css = readFileSync(join(src, 'app/globals.css'), 'utf8');

function block(sel: string): Record<string, string> {
  const start = css.indexOf(`${sel} {`);
  const body = css.slice(start, css.indexOf('}', start));
  return Object.fromEntries([...body.matchAll(/--([\w-]+):\s*(#[0-9a-f]{6});/gi)].map((m) => [m[1], m[2]]));
}
const light = block(':root');
const dark = block('.dark');
const sys = block('  .theme-system');

// Switch (Light/Dark/System) x OS (light/dark) -> palette actually applied by globals.css.
const matrix: [string, string, Record<string, string>][] = [
  ['Light', 'OS light', light],
  ['Light', 'OS dark', light],
  ['Dark', 'OS light', dark],
  ['Dark', 'OS dark', dark],
  ['System', 'OS light', light],
  ['System', 'OS dark', { ...light, ...sys }],
];

describe('theme matrix', () => {
  for (const [mode, os, t] of matrix) {
    it(`${mode} + ${os}: TOTAL and status pills have at least 4.5:1`, () => {
      expect(contrastRatio(t.ink!, t.panel!)).toBeGreaterThanOrEqual(4.5); // TOTAL: text-ink on bg-panel
      for (const s of ['ok', 'warn', 'bad', 'expired', 'superseded']) {
        expect(contrastRatio(t[s]!, t[`${s}-soft`]!)).toBeGreaterThanOrEqual(4.5);
      }
    });
  }

  it('no Tailwind dark: variants (media-based) in components', () => {
    const walk = (d: string): string[] =>
      readdirSync(d).flatMap((n) => {
        const p = join(d, n);
        return statSync(p).isDirectory() ? walk(p) : /\.tsx?$/.test(n) && !/\.test\./.test(n) ? [p] : [];
      });
    for (const f of walk(src)) expect(readFileSync(f, 'utf8'), f).not.toMatch(/\bdark:[a-z]/);
  });
});
