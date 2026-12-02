// Bundled fonts for the card renderer (ADR 0052 "Fonts", T-077). Files live in packages/card-design/fonts as
// `<id>/<id>-<subset>-<400|700>.woff2` plus the licence file of each family, are read from DISK and embedded as
// `data:` URIs in the card document. Nothing is ever fetched: the document CSP only allows `font-src data:` and the
// browser aborts every non-data request.
//
// A font file that is missing is skipped (and reported once through `onMissing`): the CSS then falls back to the next
// family in the chain and finally to the fonts installed on the host. That keeps a card renderable, but only the
// bundled files make the output identical on every machine.
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { fontChain, type FontId } from '@igaro/card-design';

export type FontSubset = 'latin' | 'latin-ext' | 'cyrillic' | 'greek' | 'arabic';

// Standard unicode-range of each subset (as published in the open-licence font distributions).
const RANGES: Record<FontSubset, string> = {
  latin: 'U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD',
  'latin-ext': 'U+0100-02BA,U+02BD-02C5,U+02C7-02CC,U+02CE-02D7,U+02DD-02FF,U+0304,U+0308,U+0329,U+1D00-1DBF,U+1E00-1E9F,U+1EF2-1EFF,U+2020,U+20A0-20AB,U+20AD-20C0,U+2113,U+2C60-2C7F,U+A720-A7FF',
  cyrillic: 'U+0301,U+0400-045F,U+0490-0491,U+04B0-04B1,U+2116',
  greek: 'U+0370-0377,U+037A-037F,U+0384-038A,U+038C,U+038E-03A1,U+03A3-03FF',
  arabic: 'U+0600-06FF,U+0750-077F,U+0870-088E,U+0890-0891,U+0898-08E1,U+08E3-08FF,U+200C-200E,U+2010-2011,U+204F,U+2E41,U+FB50-FDFF,U+FE70-FE74,U+FE76-FEFC',
};

/** Subsets shipped per family (Latin for all, plus the scripts the fallback fonts cover). */
export const FONT_SUBSETS: Record<FontId, FontSubset[]> = {
  montserrat: ['latin', 'latin-ext'],
  inter: ['latin', 'latin-ext'],
  roboto: ['latin', 'latin-ext'],
  lato: ['latin', 'latin-ext'],
  'open-sans': ['latin', 'latin-ext'],
  poppins: ['latin', 'latin-ext'],
  'noto-sans': ['latin', 'latin-ext', 'cyrillic', 'greek'],
  merriweather: ['latin', 'latin-ext'],
  'playfair-display': ['latin', 'latin-ext'],
  amiri: ['latin', 'arabic'],
};

export const FONT_LABEL: Record<FontId, string> = {
  montserrat: 'Montserrat',
  inter: 'Inter',
  roboto: 'Roboto',
  lato: 'Lato',
  'open-sans': 'Open Sans',
  poppins: 'Poppins',
  'noto-sans': 'Noto Sans',
  merriweather: 'Merriweather',
  'playfair-display': 'Playfair Display',
  amiri: 'Amiri',
};

/** The CSS font-family name of a bundled font in the card document. A closed set: never data. */
export const cssFamily = (id: FontId): string => `igaro-${id}`;

/** Hosts without the files still get a readable card (host fonts, then generic sans-serif). */
const SYSTEM_STACK = "'DejaVu Sans', 'Liberation Sans', Arial, Helvetica, sans-serif";

/**
 * font-family value: the chosen family, then the chain (noto-sans, amiri), then the host fonts. Single quotes, because
 * the value is written inside a double-quoted style attribute.
 */
export function cssFontStack(id: FontId): string {
  return `${fontChain(id).map((f) => `'${cssFamily(f)}', '${FONT_LABEL[f]}'`).join(', ')}, ${SYSTEM_STACK}`;
}

export const defaultFontDir = (): string => fileURLToPath(new URL('../../../packages/card-design/fonts/', import.meta.url));

// General punctuation, currency symbols and letterlike symbols are covered by the Latin subsets.
const latinCovered = (c: number): boolean =>
  c <= 0x24f || (c >= 0x2000 && c <= 0x206f) || (c >= 0x20a0 && c <= 0x20cf) || (c >= 0x2100 && c <= 0x214f);

/** True when any character is outside Latin (then the fallback families with Cyrillic, Greek and Arabic are embedded). */
export function needsScriptFallback(texts: Iterable<string>): boolean {
  for (const t of texts) for (const ch of t) if (!latinCovered(ch.codePointAt(0)!)) return true;
  return false;
}

export interface FontLoader {
  /** @font-face rules (data: URIs) for these families; fallback families (noto-sans, amiri) only when `fallback` is set. */
  css(ids: readonly FontId[], fallback: boolean): string;
}

export interface FontLoaderOptions {
  dir?: string;
  /** Called once per missing file with a fixed description (no path), so a missing bundle is visible in the logs. */
  onMissing?: (file: string) => void;
}

const FILE_MAX_BYTES = 1024 * 1024;

export function createFontLoader(opts: FontLoaderOptions = {}): FontLoader {
  const dir = opts.dir ?? defaultFontDir();
  const cache = new Map<string, string | null>();
  const reported = new Set<string>();
  const load = (id: FontId, subset: FontSubset, weight: 400 | 700): string | null => {
    const name = `${id}/${id}-${subset}-${weight}.woff2`;
    const hit = cache.get(name);
    if (hit !== undefined) return hit;
    let out: string | null = null;
    const path = `${dir.replace(/\/+$/, '')}/${name}`;
    try {
      if (existsSync(path)) {
        const bytes = readFileSync(path);
        // wOF2 magic: a file that is not a font is never embedded.
        if (bytes.length > 4 && bytes.length <= FILE_MAX_BYTES && bytes.toString('latin1', 0, 4) === 'wOF2') out = bytes.toString('base64');
      }
    } catch {
      out = null;
    }
    if (out === null && !reported.has(name)) {
      reported.add(name);
      opts.onMissing?.(name);
    }
    cache.set(name, out);
    return out;
  };
  return {
    css(ids, fallback) {
      const want = new Set<FontId>(ids);
      if (fallback) {
        want.add('noto-sans');
        want.add('amiri');
      }
      const rules: string[] = [];
      for (const id of [...want].sort()) {
        for (const subset of FONT_SUBSETS[id]) {
          // The Cyrillic, Greek and Arabic subsets are only worth embedding when text needs them.
          if (!fallback && subset !== 'latin' && subset !== 'latin-ext') continue;
          for (const weight of [400, 700] as const) {
            const b64 = load(id, subset, weight);
            if (!b64) continue;
            rules.push(
              `@font-face{font-family:"${cssFamily(id)}";font-style:normal;font-weight:${weight};font-display:block;src:url(data:font/woff2;base64,${b64}) format("woff2");unicode-range:${RANGES[subset]}}`,
            );
          }
        }
      }
      return rules.join('\n');
    },
  };
}
