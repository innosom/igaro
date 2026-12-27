// Bundled fonts through REAL headless Chrome (T-146, ADR 0052): a card and a certificate render for every family with
// no missing-font warning, the bundle changes the drawing (different families, different pixels), and a name in Arabic,
// Cyrillic or Greek pulls in the bundled fallback faces. Skipped when no Chrome executable exists.
import { describe, expect, it } from 'vitest';
import { BUILT_INS, FONT_IDS, type CardTheme } from '@igaro/card-design';
import { composeCardHtml } from './card-compose.js';
import type { DesignImages } from './card-design-html.js';
import { findChrome } from './config.js';
import { TEST_CHROME_TIMEOUT_MS, withLaunchRetry } from './chrome-test-util.js';
import { ChromeCardRenderer } from './card-render.js';
import { createFontLoader } from './card-fonts.js';
import { decodePng } from './design-asset-image.js';
import { solid } from './test-png.js';

const chrome = findChrome();
const URL_OK = 'https://verify.igaro.app/v/AbCdEfGhIjKlMnOpQrStUv';
const baseTheme: CardTheme = {
  primaryColor: '#1d4ed8',
  secondaryColor: '#0f172a',
  accentColor: '#b45309',
  textColor: '#111111',
  backgroundColor: '#ffffff',
  headingFont: 'noto-sans',
  bodyFont: 'noto-sans',
};
const data = {
  institutionName: 'Example University',
  cardTitle: 'Student ID',
  typeName: 'Student ID',
  holderName: 'Ada Lovelace',
  idNumber: 'S-1001',
  credentialNumber: 'IG-2026-000001',
  issuedAt: '2026-11-26T10:00:00.000Z',
  expiresAt: '2027-11-26T10:00:00.000Z',
  attributes: { program: 'BSc Mathematics' },
  attributeLabels: { program: 'Programme' },
};
const images: DesignImages = { logo: null, logoDark: null, photo: { mime: 'image/png', bytes: solid(40, 50, [200, 30, 30]) }, frontBg: null, backBg: null };

describe.skipIf(!chrome)('bundled card fonts with headless Chrome', () => {
  const opts = { executablePath: chrome ?? '/nonexistent', noSandbox: process.env.CHROME_NO_SANDBOX !== 'false', timeoutMs: TEST_CHROME_TIMEOUT_MS };
  const renderer = withLaunchRetry(new ChromeCardRenderer(opts));
  const missing: string[] = [];
  const fonts = createFontLoader({ onMissing: (f) => missing.push(f) });
  const card = BUILT_INS.find((b) => b.id === 'id-classic')!;
  const cert = BUILT_INS.find((b) => b.id === 'cert-classic')!;

  const draw = async (b: (typeof BUILT_INS)[number], font: (typeof FONT_IDS)[number], over: Partial<typeof data> = {}) => {
    const { html } = composeCardHtml({
      template: b.template,
      theme: { ...baseTheme, headingFont: font, bodyFont: font },
      data: { ...data, ...over },
      verifyUrl: URL_OK,
      images,
      bleedMm: 0,
      fonts,
    });
    const t0 = Date.now();
    const out = await renderer.render({ html, canvas: b.template.canvas, bleedMm: 0, hasBack: b.template.back !== null, pdf: false });
    return { html, out, ms: Date.now() - t0 };
  };

  const pngs = new Map<string, Buffer>();
  for (const font of FONT_IDS) {
    it(`${font}: card and certificate render, nothing blocked, no missing file`, async () => {
      for (const b of [card, cert]) {
        const { out, ms } = await draw(b, font);
        expect(out.blockedRequests).toBe(0);
        expect(decodePng(out.png).width).toBeGreaterThan(500);
        if (b === card) pngs.set(font, out.png);
        console.info(`font ${font} ${b.id}: ${out.png.length} bytes png, ${ms} ms`);
      }
      expect(missing).toEqual([]);
    }, 120_000);
  }

  it('the families draw differently (the bundle, not the host, decides the look)', () => {
    const distinct = new Set([...pngs.values()].map((b) => b.toString('base64')));
    expect(distinct.size).toBeGreaterThanOrEqual(FONT_IDS.length - 1);
  });

  const scripts: [string, string, string][] = [
    ['Arabic', 'أحمد علي', 'amiri'],
    ['Cyrillic', 'Иван Петров', 'noto-sans'],
    ['Greek', 'Αλέξανδρος Παπαδόπουλος', 'noto-sans'],
  ];
  for (const [label, name, face] of scripts) {
    it(`${label} name uses the bundled fallback (${face})`, async () => {
      const { html, out } = await draw(card, 'montserrat', { holderName: name });
      expect(html).toContain(`igaro-${face}`);
      expect(out.blockedRequests).toBe(0);
      expect(missing).toEqual([]);
    }, 120_000);
  }
});
