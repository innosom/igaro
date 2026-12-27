// Unit tests for card.render (T-039, T-077): template escaping, QR content, photo hash binding, job contract, design
// resolution and handler flow with a fake pool and renderer. No browser, no database.
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { BUILT_INS, cloneTemplate, type CardTheme, type Template } from '@igaro/card-design';
import { createLogger } from './logger.js';
import { pdfPages } from './test-pdf.js';
import { fitPdfMediaBox } from './pdf-box.js';
import {
  CARD_CSP,
  assertVerifyUrl,
  effectiveBleedMm,
  esc,
  printSpec,
  qrMatrix,
  qrSvg,
  safeColor,
  sniffImage,
} from './card-template.js';
import { composeCardHtml, type ComposeInput } from './card-compose.js';
import { createFontLoader, cssFontStack, needsScriptFallback } from './card-fonts.js';
import {
  attributeLabelMap,
  CardRenderNotFoundError,
  photoIfHashMatches,
  readSignedView,
  runCardRender,
  type CardRenderer,
  type RenderRequest,
} from './card-render.js';
import {
  CARD_RENDER_QUEUE,
  cardRenderSingletonKey,
  cardStorageKeys,
  enqueueCardRender,
  parseCardRenderJobData,
} from './card-render-job.js';
import { MemoryWorkerStorage } from './card-storage.js';
import { isAbsoluteChromePath, loadWorkerConfig, parseBleedMm } from './config.js';

const TOKEN = 'AbCdEfGhIjKlMnOpQrStUv';
const URL_OK = `https://verify.igaro.app/v/${TOKEN}`;
const INST = '11111111-1111-4111-8111-111111111111';
const CRED = '22222222-2222-4222-8222-222222222222';
const TYPE = '33333333-3333-4333-8333-333333333333';
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('rest-of-image')]);
const sha = (b: Buffer): string => createHash('sha256').update(b).digest('hex');

const theme: CardTheme = {
  primaryColor: '#1d4ed8',
  secondaryColor: '#0f172a',
  accentColor: '#b45309',
  textColor: '#111111',
  backgroundColor: '#ffffff',
  headingFont: 'noto-sans',
  bodyFont: 'noto-sans',
};
const noFonts = createFontLoader({ dir: join(tmpdir(), 'igaro-no-such-font-dir') });
const builtIn = (id: string): Template => cloneTemplate(BUILT_INS.find((b) => b.id === id)!.template);

const compose = (over: Omit<Partial<ComposeInput>, 'data'> & { data?: Partial<ComposeInput['data']> } = {}): string =>
  composeCardHtml({
    template: builtIn('id-classic'),
    theme,
    verifyUrl: URL_OK,
    images: { logo: null, logoDark: null, photo: null, frontBg: null, backBg: null },
    bleedMm: 0,
    fonts: noFonts,
    ...over,
    data: {
      institutionName: 'Example University',
      cardTitle: 'Student ID',
      typeName: 'Student ID',
      holderName: 'Ada Lovelace',
      idNumber: 'S-1001',
      credentialNumber: 'IG-2026-000001',
      issuedAt: '2026-11-26T10:00:00.000Z',
      expiresAt: null,
      attributes: { Programme: 'Mathematics' },
      attributeLabels: {},
      ...over.data,
    },
  }).html;

describe('built-in header without a logo (T-147, T-148)', () => {
  it('closes the logo space for the built-in and for an unchanged copy; a changed copy is drawn as saved; a real logo changes nothing', () => {
    const asBuiltIn = compose({ builtInId: 'id-classic' });
    // an unchanged saved copy (no id given) is detected and drawn like the built-in
    expect(compose({})).toBe(asBuiltIn);
    expect(compose({ builtInId: null })).toBe(asBuiltIn);
    // one changed value: drawn as saved, not closed
    const changed = builtIn('id-classic');
    changed.front.elements[0] = { ...changed.front.elements[0]!, y: changed.front.elements[0]!.y + 1 };
    const savedAsIs = compose({ template: changed });
    expect(savedAsIs).not.toBe(asBuiltIn);
    // with a real logo nothing moves, with or without the built-in id
    const withLogo = { logo: { mime: 'image/png' as const, bytes: PNG }, logoDark: null, photo: null, frontBg: null, backBg: null };
    expect(compose({ images: withLogo, builtInId: 'id-classic' })).toBe(compose({ images: withLogo }));
  });
});

describe('template escaping', () => {
  it('escapes every dynamic text field', () => {
    const evil = `<script>alert(1)</script><img src=x onerror=alert(2)>"'&\``;
    const html = compose({
      data: { institutionName: evil, cardTitle: evil, holderName: evil, idNumber: evil, typeName: evil, credentialNumber: evil, attributes: { [evil]: evil } },
      template: builtIn('cert-classic'),
    });
    expect(html).not.toContain('<script');
    expect(html).not.toMatch(/<img[^>]*onerror/i);
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    // the only <img> tags are ours (none here: no logo, no photo, no background)
    expect(html).not.toMatch(/<img\b/);
    expect(html).toContain(`content="${CARD_CSP}"`);
  });

  it('the CSP allows data: fonts and images only, and no script at all', () => {
    expect(CARD_CSP).toContain("default-src 'none'");
    expect(CARD_CSP).toContain('font-src data:');
    expect(CARD_CSP).toContain('img-src data:');
    expect(CARD_CSP).toContain("script-src 'none'");
    expect(CARD_CSP).not.toMatch(/https?:|\*/);
  });

  it('strips bidi and control characters', () => {
    expect(esc('A‮B​C\u0000D')).toBe('ABCD');
  });

  it('colours: only #rgb or #rrggbb survive, anything else falls back', () => {
    expect(safeColor('#ABC', '#000000')).toBe('#aabbcc');
    expect(safeColor('#12ab34', '#000000')).toBe('#12ab34');
    for (const bad of ['red', 'url(http://x)', '#12345', '#1234567', 'expression(1)', '#fff;}</style><script>', '']) {
      expect(safeColor(bad, '#111111')).toBe('#111111');
    }
  });

  it('images become data: URLs with a sniffed type, never the stored name or type', () => {
    const html = compose({ images: { logo: { mime: 'image/png', bytes: PNG }, logoDark: null, photo: { mime: 'image/png', bytes: PNG }, frontBg: null, backBg: null } });
    const srcs = [...html.matchAll(/src="([^"]*)"/g)].map((m) => m[1]);
    expect(srcs).toHaveLength(2);
    for (const s of srcs) expect(s).toMatch(/^data:image\/png;base64,[A-Za-z0-9+/=]+$/);
    expect(html).not.toMatch(/url\((?!data:)/);
    expect(sniffImage(Buffer.from('<svg onload=alert(1)>'))).toBeNull();
    expect(sniffImage(Buffer.from('GIF89a'))).toBeNull();
  });

  it('shows the fixed verification text and the host of the verify URL', () => {
    expect(compose()).toContain('Verify only at verify.igaro.app');
    expect(compose({ template: builtIn('cert-classic') })).toContain('Verify only at verify.igaro.app');
  });
});

describe('design elements (T-077)', () => {
  it('draws every text element at its mm position with theme colours resolved', () => {
    const html = compose();
    // header rect (theme.primary) and the holder name box of id-classic (28,16 34x8 mm)
    expect(html).toContain('data-id="header" style="left:0mm;top:0mm;width:85.6mm;height:12mm;background:#1d4ed8');
    expect(html).toMatch(/data-id="holder-name" data-size="11" data-min="6.6" data-lines="3" data-list="0" data-name="1" style="left:28mm;top:16mm;width:34mm;height:9mm/);
    // header text uses the "on colour" of the primary (white on #1d4ed8)
    expect(html).toMatch(/data-id="institution-name"[^>]*><div class="tx one" style="[^"]*color:#ffffff/);
    expect(html).toContain('>Ada Lovelace<');
  });

  it('theme colours follow the institution theme', () => {
    const html = compose({ theme: { ...theme, primaryColor: '#b91c1c', textColor: '#222222', backgroundColor: '#fefce8' } });
    expect(html).toContain('background:#b91c1c');
    expect(html).toContain('color:#222222');
    expect(html).toContain('background:#fefce8'); // page colour (theme.background)
    expect(html).not.toContain('#1d4ed8');
  });

  it('the QR is the last element of the front page, whatever the template order is', () => {
    const t = builtIn('id-classic');
    const qr = t.front.elements.find((e) => e.type === 'qr')!;
    t.front.elements = [qr, ...t.front.elements.filter((e) => e !== qr)]; // QR first in the template
    const html = compose({ template: t });
    const ids = [...html.matchAll(/class="el[^"]*" data-id="([^"]*)"/g)].map((m) => m[1]);
    expect(ids[ids.length - 1]).toBe('qr');
    expect(ids.filter((i) => i === 'qr')).toHaveLength(1);
  });

  it('a QR colour under 4.5:1 against the white tile is drawn #000000; a passing colour is kept', () => {
    const withQr = (color: string): string => {
      const t = builtIn('id-classic');
      for (const e of t.front.elements) if (e.type === 'qr') e.color = color as typeof e.color;
      return compose({ template: t });
    };
    const fillOf = (html: string): string => /aria-label="QR code"[^>]*>.*?<path d="[^"]*" fill="(#[0-9a-f]{6})"/s.exec(html)![1]!;
    expect(fillOf(withQr('#cccccc'))).toBe('#000000'); // ~1.6:1
    expect(fillOf(withQr('#ffff00'))).toBe('#000000');
    expect(fillOf(withQr('#1d4ed8'))).toBe('#1d4ed8'); // 6.7:1
  });

  it('a hidden QR is still drawn (never honoured), a hidden other element is not', () => {
    const t = builtIn('id-classic');
    for (const e of t.front.elements) if (e.type === 'qr' || e.type === 'typeName') e.hidden = true;
    const html = compose({ template: t });
    expect(html).toContain('data-id="qr"');
    expect(html).not.toContain('data-id="type-name"');
  });

  it('the QR holds only the verify URL: every holder and credential field can change without moving a module', () => {
    const path = (h: string): string => /<path d="([^"]*)" fill="#000000"/.exec(h)![1]!; // the QR modules, not the photo placeholder
    const a = compose();
    const b = compose({ data: { holderName: 'Someone Else', credentialNumber: 'X', idNumber: 'Y', attributes: {} } });
    expect(path(a)).toBe(path(b));
    expect(a).toContain(qrSvg(URL_OK));
    expect(path(compose({ verifyUrl: `https://verify.igaro.app/v/${TOKEN.replace('A', 'B')}` }))).not.toBe(path(a));
    expect(qrMatrix(URL_OK).length).toBeGreaterThan(20);
  });

  it('the QR draws on an opaque white tile with a 4-module quiet zone, in the template colour', () => {
    const svg = qrSvg(URL_OK, '#111827');
    const n = qrMatrix(URL_OK).length;
    expect(svg).toContain(`viewBox="0 0 ${n + 8} ${n + 8}"`);
    expect(svg).toContain('fill="#ffffff"/>');
    expect(svg).toContain('fill="#111827"');
    for (const bad of ['red', '#FFF', 'url(x)', '#12345g']) expect(() => qrSvg(URL_OK, bad)).toThrow();
  });

  it('photo: top-anchored cover in a fixed frame; no photo gives the neutral placeholder', () => {
    const withPhoto = compose({ images: { logo: null, logoDark: null, photo: { mime: 'image/png', bytes: PNG }, frontBg: null, backBg: null } });
    expect(withPhoto).toMatch(/\.pi \{[^}]*object-fit: cover; object-position: center top/);
    expect(withPhoto).toContain('<img class="pi" alt="" src="data:image/png');
    const without = compose();
    expect(without).toContain('class="pi ph"');
    expect(without).not.toContain('<img class="pi"');
  });

  it('a background asset is drawn under the elements, with the CR80 bleed overshoot only on CR80', () => {
    const t = builtIn('id-classic');
    const bg = { mime: 'image/png' as const, bytes: PNG };
    const html = compose({ template: t, images: { logo: null, logoDark: null, photo: null, frontBg: bg, backBg: null } });
    expect(html).toContain('class="bg" alt="" src="data:image/png');
    expect(html).toContain('left:-3mm;top:-3mm;width:91.6mm;height:60mm');
    expect(html.indexOf('class="bg"')).toBeLessThan(html.indexOf('data-id="header"'));
    const cert = compose({ template: builtIn('cert-classic'), images: { logo: null, logoDark: null, photo: null, frontBg: bg, backBg: null } });
    expect(cert).toContain('left:0mm;top:0mm;width:297mm;height:210mm');
  });

  it('a back side becomes a second page; the watermark appears on every page of a preview', () => {
    const t = builtIn('id-classic');
    t.back = { backgroundColor: 'theme.background', backgroundAssetId: null, elements: [] };
    const html = compose({ template: t, watermark: 'SAMPLE - NOT VALID' });
    expect(html.match(/<section class="page"/g)).toHaveLength(2);
    expect(html.match(/class="wm"/g)).toHaveLength(2);
    expect(compose()).not.toContain('class="wm"');
  });

  it('cardTitle falls back to the type name, optional elements disappear without data', () => {
    const t = builtIn('id-classic');
    const html = compose({ template: t, data: { cardTitle: null, typeName: 'Library Pass', idNumber: null, expiresAt: null } });
    expect(html).toContain('>Library Pass<');
    expect(html).not.toContain('data-id="id-number"');
    expect(html).not.toContain('data-id="expires-at"');
  });

  it('attribute lists use labels, attribute elements can hide their label', () => {
    const t = builtIn('cert-classic');
    const html = compose({ template: t, data: { attributes: { faculty: 'Science', yearOfStudy: '2' }, attributeLabels: { yearOfStudy: 'Year of study' } } });
    expect(html).toContain('>faculty: Science<');
    expect(html).toContain('>Year of study: 2<');
  });

  it('the dark logo is used on a dark fill when one exists', () => {
    const t = builtIn('id-classic');
    const img = (tag: string) => ({ mime: 'image/png' as const, bytes: Buffer.concat([PNG, Buffer.from(tag)]) });
    const html = compose({ template: t, theme: { ...theme, primaryColor: '#101820' }, images: { logo: img('LIGHT'), logoDark: img('DARK'), photo: null, frontBg: null, backBg: null } });
    const logoSrc = /class="el lg"[^>]*src="([^"]*)"/.exec(html)![1]!;
    expect(Buffer.from(logoSrc.split(',')[1]!, 'base64').toString('latin1')).toContain('DARK');
    const onLight = compose({ template: t, theme: { ...theme, primaryColor: '#fde68a' }, images: { logo: img('LIGHT'), logoDark: img('DARK'), photo: null, frontBg: null, backBg: null } });
    const lightSrc = /class="el lg"[^>]*src="([^"]*)"/.exec(onLight)![1]!;
    expect(Buffer.from(lightSrc.split(',')[1]!, 'base64').toString('latin1')).toContain('LIGHT');
  });

  it('refuses anything that is not exactly /v/<token> as the QR content', () => {
    for (const bad of [
      `https://verify.igaro.app/v/${TOKEN}?name=Ada`,
      `https://verify.igaro.app/v/${TOKEN}#x`,
      `https://verify.igaro.app/h/${TOKEN}`,
      `https://verify.igaro.app/v/short`,
      `https://u:p@verify.igaro.app/v/${TOKEN}`,
      `javascript:alert(1)`,
      `ftp://verify.igaro.app/v/${TOKEN}`,
      `https://verify.igaro.app/v/${TOKEN}/extra`,
      'not a url',
    ]) {
      expect(() => assertVerifyUrl(bad), bad).toThrow();
      expect(() => qrSvg(bad), bad).toThrow();
      expect(() => compose({ verifyUrl: bad }), bad).toThrow();
    }
    expect(() => assertVerifyUrl(URL_OK)).not.toThrow();
  });
});

describe('bundled fonts as data: URIs (T-077)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'igaro-fonts-'));
  const woff2 = (tag: string): Buffer => Buffer.concat([Buffer.from('wOF2'), Buffer.from(tag)]);
  for (const id of ['lato', 'noto-sans', 'amiri']) mkdirSync(join(dir, id));
  writeFileSync(join(dir, 'lato/lato-latin-400.woff2'), woff2('LATO400'));
  writeFileSync(join(dir, 'lato/lato-latin-700.woff2'), woff2('LATO700'));
  writeFileSync(join(dir, 'noto-sans/noto-sans-latin-400.woff2'), woff2('NOTO400'));
  writeFileSync(join(dir, 'noto-sans/noto-sans-cyrillic-400.woff2'), woff2('NOTOCYR'));
  writeFileSync(join(dir, 'amiri/amiri-arabic-400.woff2'), woff2('AMIRIAR'));
  writeFileSync(join(dir, 'lato/lato-latin-ext-400.woff2'), Buffer.from('not a font')); // wrong magic: never embedded

  it('embeds the chosen family from disk as data: URIs and nothing else', () => {
    const missing: string[] = [];
    const css = createFontLoader({ dir, onMissing: (f) => missing.push(f) }).css(['lato'], false);
    expect(css).toContain('font-family:"igaro-lato"');
    expect(css.match(/url\(data:font\/woff2;base64,/g)).toHaveLength(2);
    expect(css).not.toMatch(/url\((?!data:)/);
    expect(css).not.toContain('noto-sans'); // fallbacks only when the text needs them
    expect(missing).toContain('lato/lato-latin-ext-400.woff2'); // reported once, with a fixed file name (no path)
    expect(missing.every((m) => !m.includes(dir))).toBe(true);
  });

  it('adds the fallback families (Cyrillic, Greek, Arabic) only when text needs them', () => {
    const l = createFontLoader({ dir });
    const css = l.css(['lato'], true);
    expect(css).toContain('"igaro-noto-sans"');
    expect(css).toContain('"igaro-amiri"');
    expect(needsScriptFallback(['Ada Lovelace', 'Zoë Ångström ł'])).toBe(false);
    expect(needsScriptFallback(['Ада'])).toBe(true);
    expect(needsScriptFallback(['علي'])).toBe(true);
  });

  it('a template element that names a font gets that family, then the chain, then host fonts', () => {
    expect(cssFontStack('playfair-display')).toMatch(/^'igaro-playfair-display', 'Playfair Display', 'igaro-noto-sans', 'Noto Sans', 'igaro-amiri', 'Amiri', 'DejaVu Sans'/);
    expect(cssFontStack('inter')).not.toContain('"'); // safe inside a double-quoted style attribute
    const t = builtIn('cert-classic');
    const html = composeCardHtml({
      template: t, theme: { ...theme, headingFont: 'lato' }, verifyUrl: URL_OK, bleedMm: 0, fonts: createFontLoader({ dir }),
      images: { logo: null, logoDark: null, photo: null, frontBg: null, backBg: null },
      data: { institutionName: 'U', cardTitle: null, typeName: 'T', holderName: 'Ada', idNumber: null, credentialNumber: 'N', issuedAt: null, expiresAt: null, attributes: {}, attributeLabels: {} },
    }).html;
    expect(html).toContain("font-family:'igaro-lato'");
    expect(html).toContain('@font-face{font-family:"igaro-lato"');
    expect(html).not.toMatch(/url\((?!data:)/);
  });

  it('a missing font directory still composes (host fonts), without embedding anything', () => {
    expect(noFonts.css(['lato', 'inter'], true)).toBe('');
    expect(compose()).toContain("font-family:'igaro-noto-sans'");
  });
});

describe('document snapshots of the six built-in designs (T-077)', () => {
  // The whole document (page rules, every element at its mm position, the QR modules) with a fixed token and no
  // font files, so a change to the renderer shows up as a reviewed snapshot diff. Pixels are checked in the Chrome test.
  for (const b of BUILT_INS) {
    it(`${b.id}`, () => {
      expect(compose({ template: cloneTemplate(b.template), data: { attributes: { program: 'BSc Mathematics', faculty: 'Science' }, attributeLabels: { program: 'Programme' } } })).toMatchSnapshot();
    });
  }
});

describe('print geometry (T-067, T-077)', () => {
  it('canvas sizes in mm; bleed adds to every side of CR80 canvases only, and is capped', () => {
    expect(printSpec('CR80_LANDSCAPE')).toMatchObject({ widthMm: 85.6, heightMm: 54, bleedMm: 0 });
    expect(printSpec('CR80_PORTRAIT')).toMatchObject({ widthMm: 54, heightMm: 85.6 });
    expect(printSpec('A4_LANDSCAPE')).toMatchObject({ widthMm: 297, heightMm: 210 });
    expect(printSpec('A4_PORTRAIT')).toMatchObject({ widthMm: 210, heightMm: 297 });
    expect(printSpec('CR80_LANDSCAPE', 3)).toMatchObject({ widthMm: 91.6, heightMm: 60, bleedMm: 3 });
    expect(printSpec('CR80_PORTRAIT', 3)).toMatchObject({ widthMm: 60, heightMm: 91.6 });
    expect(printSpec('A4_LANDSCAPE', 3)).toMatchObject({ widthMm: 297, heightMm: 210, bleedMm: 0 });
    expect(effectiveBleedMm('CR80_LANDSCAPE', 99)).toBe(5);
    for (const bad of [-1, NaN, Infinity, undefined]) expect(effectiveBleedMm('CR80_LANDSCAPE', bad)).toBe(0);
  });

  it('emits a print rule with the page size and the bleed, and page breaks between sides', () => {
    expect(compose()).toContain('@page { size: 85.6mm 54mm; margin: 0; }');
    const bled = compose({ bleedMm: 3 });
    expect(bled).toContain('@page { size: 91.6mm 60mm; margin: 0; }');
    expect(bled).toContain(':root { --bl: 3mm; }');
    expect(bled).toMatch(/@media print \{[\s\S]*break-after: page/);
    expect(compose({ template: builtIn('cert-classic'), bleedMm: 3 })).toContain('@page { size: 297mm 210mm; margin: 0; }');
  });

  it('config: CARD_BLEED_MM defaults to 0 and accepts 0 to 5', () => {
    expect(parseBleedMm(undefined)).toBe(0);
    expect(parseBleedMm('')).toBe(0);
    expect(parseBleedMm('3')).toBe(3);
    expect(parseBleedMm('2.5')).toBe(2.5);
    for (const bad of ['-1', '6', 'abc', '3mm', '1e1']) expect(() => parseBleedMm(bad), bad).toThrow(/CARD_BLEED_MM/);
  });

  it('reads page sizes from a PDF MediaBox', () => {
    const pt = (mm: number): string => ((mm * 72) / 25.4).toFixed(4);
    const pdf = Buffer.from(`<< /Type /Page /MediaBox [0 0 ${pt(85.6)} ${pt(54)}] >>`);
    const [p] = pdfPages(pdf);
    expect(p!.widthMm).toBeCloseTo(85.6, 2);
    expect(p!.heightMm).toBeCloseTo(54, 2);
  });

  it('fitPdfMediaBox trims Chrome rounding in place on EVERY page without changing the byte length', () => {
    const page = '<< /Type /Page /MediaBox [0 0 242.87999 154.080002] >>\n';
    const src = Buffer.from(`%PDF-1.4\n${page}${page}xref 0 1\n`);
    const out = fitPdfMediaBox(src, 85.6, 54);
    expect(out.length).toBe(src.length);
    const pages = pdfPages(out);
    expect(pages).toHaveLength(2);
    for (const p of pages) {
      expect(p.widthMm).toBeCloseTo(85.6, 1);
      expect(p.heightMm).toBeCloseTo(54, 1);
    }
    expect(out.toString('latin1')).toContain('/MediaBox [0 1.01 242.65 154.08');
    // nothing to fit, or a page that is already smaller than asked: returned untouched
    expect(fitPdfMediaBox(Buffer.from('%PDF no box'), 85.6, 54).toString()).toBe('%PDF no box');
    expect(fitPdfMediaBox(src, 200, 54).equals(src)).toBe(true);
  });
});

describe('attribute labels', () => {
  it('builds the label map from the type schema, ignoring malformed entries', () => {
    expect(attributeLabelMap([{ key: 'a', label: 'A' }, { key: 'b', label: '  ' }, null, { key: 5, label: 'x' }])).toEqual({ a: 'A' });
    expect(attributeLabelMap(null)).toEqual({});
  });
});

describe('photo bound to the signed hash', () => {
  it('uses the photo only when SHA-256(bytes) equals payload.holder.photoSha256', () => {
    expect(photoIfHashMatches(PNG, sha(PNG))).toEqual({ mime: 'image/png', bytes: PNG });
    expect(photoIfHashMatches(PNG, sha(PNG).toUpperCase())).toBeNull(); // payload hashes are lower-case; readSignedView lower-cases
    expect(photoIfHashMatches(PNG, sha(Buffer.from('another photo')))).toBeNull();
    expect(photoIfHashMatches(null, sha(PNG))).toBeNull();
    expect(photoIfHashMatches(PNG, 'nothex')).toBeNull();
  });

  it('refuses a hash-matching blob that is not an image', () => {
    const b = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>');
    expect(photoIfHashMatches(b, sha(b))).toBeNull();
  });
});

describe('signed payload view', () => {
  const payload = {
    credentialId: CRED,
    institutionId: INST,
    credentialNumber: 'IG-1',
    holder: { fullName: 'Ada', externalId: null, photoSha256: sha(PNG).toUpperCase() },
    attributes: { a: 'b', n: 5 },
    issuedAt: '2026-01-01T00:00:00.000Z',
    expiresAt: null,
  };
  it('reads display fields from the payload and drops non-string attributes', () => {
    const v = readSignedView(payload, { institutionId: INST, credentialId: CRED });
    expect(v).toMatchObject({ holderName: 'Ada', idNumber: null, photoSha256: sha(PNG), attributes: { a: 'b' } });
  });
  it('rejects a payload that belongs to another credential or tenant', () => {
    expect(() => readSignedView(payload, { institutionId: INST, credentialId: INST })).toThrow(CardRenderNotFoundError);
    expect(() => readSignedView(payload, { institutionId: CRED, credentialId: CRED })).toThrow(CardRenderNotFoundError);
    expect(() => readSignedView({}, { institutionId: INST, credentialId: CRED })).toThrow(CardRenderNotFoundError);
  });
});

describe('job contract', () => {
  it('validates ids and builds institution-scoped keys', () => {
    expect(parseCardRenderJobData({ institutionId: INST, credentialId: CRED, extra: 'x' })).toEqual({ institutionId: INST, credentialId: CRED });
    expect(() => parseCardRenderJobData({ institutionId: 'x', credentialId: CRED })).toThrow();
    expect(() => parseCardRenderJobData(null)).toThrow();
    expect(cardStorageKeys(INST, CRED)).toEqual({
      png: `institutions/${INST}/credentials/${CRED}/card.png`,
      pdf: `institutions/${INST}/credentials/${CRED}/card.pdf`,
    });
  });
  it('enqueue uses a per-credential singleton key and carries ids only', async () => {
    const sent: unknown[] = [];
    const ok = await enqueueCardRender(
      { send: (n, d, o) => (sent.push([n, d, o]), Promise.resolve('job-1')) },
      { institutionId: INST, credentialId: CRED },
    );
    expect(ok).toBe(true);
    expect(sent[0]).toEqual([CARD_RENDER_QUEUE, { institutionId: INST, credentialId: CRED }, { singletonKey: cardRenderSingletonKey(CRED) }]);
    expect(await enqueueCardRender({ send: () => Promise.resolve(null) }, { institutionId: INST, credentialId: CRED })).toBe(false);
  });
});

describe('config', () => {
  const base = { APP_DATABASE_URL: 'postgresql://u:p@localhost/db', SMTP_HOST: 'localhost', SMTP_FROM: 'a@b.test', WEB_BASE_URL: 'http://localhost:3000' };
  const s3 = { S3_BUCKET: 'igaro', S3_ACCESS_KEY: 'k', S3_SECRET_KEY: 's3cr3t-value', S3_ENDPOINT: 'http://localhost:9000' };
  it('is off without S3 and on with S3 + CHROME_PATH', () => {
    expect(loadWorkerConfig({ ...base, CHROME_PATH: '/x/chrome' }).cardRender).toBeUndefined();
    const c = loadWorkerConfig({ ...base, ...s3, CHROME_PATH: '/x/chrome', CHROME_NO_SANDBOX: 'true' }).cardRender;
    expect(c).toMatchObject({ chromePath: '/x/chrome', chromeNoSandbox: true, verifyBaseUrl: 'http://localhost:3000' });
  });
  it('CARD_FONT_DIR must be absolute when set', () => {
    expect(loadWorkerConfig({ ...base, ...s3, CHROME_PATH: '/x/chrome', CARD_FONT_DIR: '/srv/fonts' }).cardRender?.fontDir).toBe('/srv/fonts');
    expect(loadWorkerConfig({ ...base, ...s3, CHROME_PATH: '/x/chrome' }).cardRender?.fontDir).toBeUndefined();
    expect(() => loadWorkerConfig({ ...base, ...s3, CHROME_PATH: '/x/chrome', CARD_FONT_DIR: 'fonts' })).toThrow(/CARD_FONT_DIR/);
  });
  it('accepts POSIX and Windows absolute CHROME_PATH', () => {
    expect(isAbsoluteChromePath('/usr/bin/chromium', 'linux')).toBe(true);
    expect(isAbsoluteChromePath('C:\\Chrome\\chrome.exe', 'win32')).toBe(true);
    expect(isAbsoluteChromePath('C:/chrome/chrome.exe', 'win32')).toBe(true);
    expect(isAbsoluteChromePath('C:chrome.exe', 'win32')).toBe(false);
    expect(isAbsoluteChromePath('chrome\\chrome.exe', 'linux')).toBe(false);
    expect(isAbsoluteChromePath('C:\\Chrome\\chrome.exe', 'linux')).toBe(false);
    expect(isAbsoluteChromePath('/usr/bin/chromium', 'darwin')).toBe(true);
    expect(loadWorkerConfig({ ...base, ...s3, CHROME_PATH: '/usr/bin/chromium' }).cardRender?.chromePath).toBe('/usr/bin/chromium');
    expect(() => loadWorkerConfig({ ...base, ...s3, CHROME_PATH: 'chrome\\chrome.exe' })).toThrow(/absolute/);
  });
  it('rejects a relative CHROME_PATH and a partial S3 config', () => {
    expect(() => loadWorkerConfig({ ...base, ...s3, CHROME_PATH: 'chrome' })).toThrow(/absolute/);
    expect(() => loadWorkerConfig({ ...base, S3_BUCKET: 'igaro' })).toThrow(/together/);
  });
});

describe('runCardRender handler', () => {
  const logs: string[] = [];
  const logger = createLogger('debug', { write: (s: string) => void logs.push(s) });
  const payload = (photoSha256: string) => ({
    credentialId: CRED,
    institutionId: INST,
    credentialNumber: 'IG-1',
    holder: { fullName: 'Ada', externalId: 'S-1', photoSha256 },
    attributes: {},
    issuedAt: '2026-01-01T00:00:00.000Z',
    expiresAt: null,
    salt: 'SALT-MUST-NOT-BE-LOGGED',
  });
  /** Answers the credential query and, when given, the published design query and the design asset query. */
  const fakePool = (
    row: Record<string, unknown> | undefined,
    queries: string[] = [],
    extra: { design?: Record<string, unknown>; assets?: Record<string, unknown>[] } = {},
  ): Pool =>
    ({
      connect: () =>
        Promise.resolve({
          query: (sql: string, params?: unknown[]) => {
            queries.push(`${sql.split('\n')[0]}|${JSON.stringify(params ?? [])}`);
            if (/FROM credentials/.test(sql)) return Promise.resolve({ rows: row ? [row] : [] });
            if (/FROM card_designs/.test(sql)) return Promise.resolve({ rows: extra.design ? [extra.design] : [] });
            if (/FROM design_assets/.test(sql)) return Promise.resolve({ rows: extra.assets ?? [] });
            return Promise.resolve({ rows: [] });
          },
          release: () => undefined,
        }),
    }) as unknown as Pool;
  const rowFor = (p: unknown, status = 'ACTIVE') => ({
    credential_number: 'IG-1', status, payload: p, verification_token: TOKEN, type_id: TYPE, type_name: 'Student ID', kind: 'ID_CARD',
    photo_key: `institutions/${INST}/holders/h/photo/p.png`, inst_name: 'Uni', logo_key: null, logo_dark_key: null,
    primary_color: '#1d4ed8', secondary_color: '#0f172a', accent_color: '#b45309', text_color: '#111111', background_color: '#ffffff',
    heading_font: 'noto-sans', body_font: 'noto-sans', card_title: null,
  });
  const result = { png: Buffer.from('PNG'), backPng: null, pdf: Buffer.from('PDF'), blockedRequests: 0, fit: { shrunk: 0, truncated: 0 } };
  const renderer = (seen: RenderRequest[]): CardRenderer => ({ render: (req) => (seen.push(req), Promise.resolve(result)) });
  const deps = (pool: Pool, storage: MemoryWorkerStorage, seen: RenderRequest[], more: object = {}) => ({
    pool, storage, renderer: renderer(seen), verifyBaseUrl: 'https://verify.igaro.app', fonts: noFonts, logger, ...more,
  });

  it('renders the built-in default, scopes to the job institution and stores both files', async () => {
    const storage = new MemoryWorkerStorage();
    await storage.put(`institutions/${INST}/holders/h/photo/p.png`, PNG, 'image/png');
    const seen: RenderRequest[] = [];
    const queries: string[] = [];
    const out = await runCardRender(deps(fakePool(rowFor(payload(sha(PNG))), queries), storage, seen), { institutionId: INST, credentialId: CRED });
    expect(out).toBe('rendered');
    expect(queries.some((q) => q.includes('set_config') && q.includes(INST))).toBe(true);
    // design lookup: tenant id, kind and the credential's type
    expect(queries.find((q) => q.includes('FROM card_designs'))).toContain(JSON.stringify([INST, 'ID_CARD', TYPE]));
    expect(seen[0]).toMatchObject({ canvas: 'CR80_LANDSCAPE', hasBack: false, pdf: true, bleedMm: 0 });
    expect(seen[0]!.html).toContain('<img class="pi" alt="" src="data:image/png');
    expect(seen[0]!.html).toContain(qrSvg(URL_OK));
    const keys = cardStorageKeys(INST, CRED);
    expect(storage.objects.get(keys.png)).toMatchObject({ contentType: 'image/png' });
    expect(storage.objects.get(keys.pdf)).toMatchObject({ contentType: 'application/pdf' });
    // nothing sensitive in the logs
    const all = logs.join('\n');
    for (const secret of [TOKEN, 'SALT-MUST-NOT-BE-LOGGED']) expect(all).not.toContain(secret);
  });

  it('draws a published design instead of the built-in, with its background and back side', async () => {
    const t = builtIn('id-band');
    t.front.backgroundAssetId = '44444444-4444-4444-8444-444444444444';
    t.back = { backgroundColor: 'theme.background', backgroundAssetId: null, elements: [] };
    const storage = new MemoryWorkerStorage();
    const bgKey = `institutions/${INST}/design-assets/44444444-4444-4444-8444-444444444444.png`;
    await storage.put(bgKey, PNG, 'image/png');
    const seen: RenderRequest[] = [];
    const pool = fakePool(rowFor(payload(sha(PNG))), [], {
      design: { id: '55555555-5555-4555-8555-555555555555', credential_type_id: TYPE, template: t },
      assets: [{ id: '44444444-4444-4444-8444-444444444444', purpose: 'BACKGROUND', canvas: 'CR80_LANDSCAPE', status: 'READY', output_key: bgKey }],
    });
    const out = await runCardRender(deps(pool, storage, seen, { bleedMm: 3 }), { institutionId: INST, credentialId: CRED });
    expect(out).toBe('rendered');
    expect(seen[0]).toMatchObject({ canvas: 'CR80_LANDSCAPE', hasBack: true, bleedMm: 3 });
    expect(seen[0]!.html).toContain('data-id="band"'); // id-band's colour band, not id-classic's header
    expect(seen[0]!.html).not.toContain('data-id="header"');
    expect(seen[0]!.html).toContain('class="bg"');
    expect(seen[0]!.html).toContain('@page { size: 91.6mm 60mm');
    expect(logs.join('\n')).toContain('"design":"type"');
  });

  it('falls back to the built-in when the stored design is invalid, and ignores a background that is no longer usable', async () => {
    const storage = new MemoryWorkerStorage();
    const seen: RenderRequest[] = [];
    const bad = { ...builtIn('id-band'), schema: 'igaro.card-design.v2' };
    const pool = fakePool(rowFor(payload(sha(PNG))), [], { design: { id: '55555555-5555-4555-8555-555555555555', credential_type_id: null, template: bad } });
    await runCardRender(deps(pool, storage, seen), { institutionId: INST, credentialId: CRED });
    expect(seen[0]!.html).toContain('data-id="header"'); // id-classic, the built-in default
    expect(logs.join('\n')).toContain('published card design failed validation');

    // asset deleted or rejected since publishing: drawn without the background, not replaced by the built-in
    const t = builtIn('id-band');
    t.front.backgroundAssetId = '44444444-4444-4444-8444-444444444444';
    seen.length = 0;
    const pool2 = fakePool(rowFor(payload(sha(PNG))), [], { design: { id: '55555555-5555-4555-8555-555555555555', credential_type_id: null, template: t }, assets: [] });
    await runCardRender(deps(pool2, storage, seen), { institutionId: INST, credentialId: CRED });
    expect(seen[0]!.html).toContain('data-id="band"');
    expect(seen[0]!.html).not.toContain('class="bg"');
  });

  it('never loads a logo or background from another tenant prefix', async () => {
    const storage = new MemoryWorkerStorage();
    const foreign = `institutions/${CRED}/logo/x.png`;
    await storage.put(foreign, PNG, 'image/png');
    const seen: RenderRequest[] = [];
    await runCardRender(deps(fakePool({ ...rowFor(payload(sha(PNG))), logo_key: foreign, logo_dark_key: foreign }), storage, seen), { institutionId: INST, credentialId: CRED });
    expect(seen[0]!.html).not.toContain('class="el lg"');
  });

  it('omits the photo when its hash does not match the signed hash', async () => {
    const storage = new MemoryWorkerStorage();
    await storage.put(`institutions/${INST}/holders/h/photo/p.png`, PNG, 'image/png');
    const seen: RenderRequest[] = [];
    const out = await runCardRender(
      deps(fakePool(rowFor(payload(sha(Buffer.from('the originally issued photo'))))), storage, seen),
      { institutionId: INST, credentialId: CRED },
    );
    expect(out).toBe('rendered');
    expect(seen[0]!.html).not.toContain('<img class="pi"');
    expect(seen[0]!.html).toContain('class="pi ph"');
    expect(seen[0]!.html).not.toContain(PNG.toString('base64'));
  });

  it('skips non-ACTIVE credentials and throws for unknown ones (retryable)', async () => {
    const storage = new MemoryWorkerStorage();
    const seen: RenderRequest[] = [];
    const d = (row: ReturnType<typeof rowFor> | undefined) => deps(fakePool(row), storage, seen);
    expect(await runCardRender(d(rowFor(payload(sha(PNG)), 'REVOKED')), { institutionId: INST, credentialId: CRED })).toBe('skipped_not_active');
    expect(seen).toHaveLength(0);
    await expect(runCardRender(d(undefined), { institutionId: INST, credentialId: CRED })).rejects.toBeInstanceOf(CardRenderNotFoundError);
  });
});
