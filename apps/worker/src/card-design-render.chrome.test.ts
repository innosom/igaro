// The card renderer through REAL headless Chrome (T-077, ADR 0052): the six built-in designs, a custom design with a
// background and a back side, text fitting, QR scannability from the PNG and from the print PDF, PNG/PDF page geometry.
// Skipped when no Chrome executable exists, like the other Chrome tests. No external network is used.
import { writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { BUILT_INS, cloneTemplate, type CardTheme, type Template } from '@igaro/card-design';
import { composeCardHtml } from './card-compose.js';
import type { DesignImages } from './card-design-html.js';
import { findChrome } from './config.js';
import { TEST_CHROME_TIMEOUT_MS, withLaunchRetry } from './chrome-test-util.js';
import { ChromeCardRenderer } from './card-render.js';
import { createFontLoader } from './card-fonts.js';
import { decodePng } from './design-asset-image.js';
import { CANVAS_OUTPUT, ChromeDesignAssetRenderer } from './design-asset-render.js';
import { pdfPages } from './test-pdf.js';
import { decodeQrFromPng } from './test-qr.js';
import { encodePng, solid } from './test-png.js';

const chrome = findChrome();
let dumpSeq = 0;
const TOKEN = 'AbCdEfGhIjKlMnOpQrStUv';
const URL_OK = `https://verify.igaro.app/v/${TOKEN}`;

const theme: CardTheme = {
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
  attributes: { program: 'BSc Mathematics', faculty: 'Science' },
  attributeLabels: { program: 'Programme', faculty: 'Faculty' },
};
// No bundled font files in this directory: the host fonts draw the text, which is fine for geometry and QR checks.
const fonts = createFontLoader({ dir: '/nonexistent-card-fonts' });
const photo = { mime: 'image/png' as const, bytes: solid(40, 50, [200, 30, 30]) };
const NO_IMAGES: DesignImages = { logo: null, logoDark: null, photo, frontBg: null, backBg: null };

describe.skipIf(!chrome)('card renderer with headless Chrome', () => {
  // CI containers often lack user namespaces; only this test's own trusted HTML is loaded, so this is safe here.
  const opts = { executablePath: chrome ?? '/nonexistent', noSandbox: process.env.CHROME_NO_SANDBOX !== 'false', timeoutMs: TEST_CHROME_TIMEOUT_MS };
  const renderer = withLaunchRetry(new ChromeCardRenderer(opts));
  const rasteriser = new ChromeDesignAssetRenderer(opts);

  const draw = async (template: Template, over: { images?: DesignImages; bleedMm?: number; data?: Partial<typeof data> } = {}) => {
    const bleedMm = over.bleedMm ?? 0;
    const { html } = composeCardHtml({
      template,
      theme,
      data: { ...data, ...over.data },
      verifyUrl: URL_OK,
      images: over.images ?? NO_IMAGES,
      bleedMm,
      fonts,
    });
    const out = await renderer.render({ html, canvas: template.canvas, bleedMm, hasBack: template.back !== null, pdf: true });
    // Developer aid: CARD_RENDER_DUMP_DIR=/some/absolute/dir keeps the PNGs for a look at the result.
    const dump = process.env.CARD_RENDER_DUMP_DIR;
    if (dump) writeFileSync(`${dump}/${template.canvas}-${dumpSeq++}.png`, out.png);
    return { html, out };
  };
  /** The first page of a card PDF, rasterised by the same locked-down Chrome + pdf.js the asset worker uses. */
  const rasterisePdf = async (pdf: Buffer, canvas: Template['canvas']) => {
    const r = await rasteriser.render({ kind: 'pdf', bytes: pdf, canvas });
    return r.png;
  };

  for (const b of BUILT_INS) {
    it(`built-in ${b.id}: 300 dpi PNG, exact print page, scannable QR in both`, async () => {
      const { out } = await draw(b.template);
      const px = decodePng(out.png);
      const trim = { CR80_LANDSCAPE: [85.6, 54], CR80_PORTRAIT: [54, 85.6], A4_LANDSCAPE: [297, 210], A4_PORTRAIT: [210, 297] }[b.canvas]!;
      expect(Math.abs(px.width - (trim[0]! / 25.4) * 300)).toBeLessThanOrEqual(1);
      expect(Math.abs(px.height - (trim[1]! / 25.4) * 300)).toBeLessThanOrEqual(1);
      expect(out.blockedRequests).toBe(0);
      if (b.id === 'id-classic') {
        // elements sit at their mm positions: the header band is the theme primary, the photo box holds the (red) photo
        const mmPx = (v: number): number => Math.round((v / 25.4) * 300);
        const at = (x: number, y: number): number[] => [0, 1, 2].map((k) => px.data[4 * (mmPx(y) * px.width + mmPx(x)) + k]!);
        expect(at(1, 1)).toEqual([0x1d, 0x4e, 0xd8]); // header 0..12 mm
        expect(at(14, 28)).toEqual([200, 30, 30]); // photo box 4..24 x 16..41 mm
        expect(at(40, 50)).toEqual([255, 255, 255]); // body background (theme.background)
      }
      // the QR decoded from the PNG is exactly the verification URL
      expect(decodeQrFromPng(out.png)).toBe(URL_OK);
      // print PDF: one page of exactly the trim size (no bleed configured)
      const pages = pdfPages(out.pdf!);
      expect(pages).toHaveLength(1);
      expect(Math.abs(pages[0]!.widthMm - trim[0]!)).toBeLessThan(0.05);
      expect(Math.abs(pages[0]!.heightMm - trim[1]!)).toBeLessThan(0.05);
      // and the QR in the PDF decodes to the same URL (PNG and PDF are the same document)
      expect(decodeQrFromPng(await rasterisePdf(out.pdf!, b.canvas))).toBe(URL_OK);
    }, 120_000);
  }

  it('custom design: background image, back side, bleed; the PNG never has a bleed and the QR stays scannable', async () => {
    const t = cloneTemplate(BUILT_INS.find((x) => x.id === 'id-classic')!.template);
    t.front.backgroundAssetId = '11111111-1111-4111-8111-111111111111';
    t.front.elements = t.front.elements.filter((e) => e.id !== 'header'); // let the background show through
    t.back = {
      backgroundColor: '#fde68a',
      backgroundAssetId: null,
      elements: [
        { id: 'back-text', type: 'text', x: 5, y: 5, width: 70, height: 8, hidden: false, content: 'Property of the university', font: 'body', size: 9, weight: 700, color: '#111111', align: 'left', verticalAlign: 'middle', uppercase: false, fill: null, maxLines: 1 },
      ],
    };
    const o = CANVAS_OUTPUT.CR80_LANDSCAPE; // 1082 x 709 px incl. 3 mm bleed
    const bg = encodePng(o.width, o.height, () => [10, 120, 60, 255]);
    const { out } = await draw(t, { images: { ...NO_IMAGES, frontBg: { mime: 'image/png', bytes: bg } }, bleedMm: 3 });
    // PNG: trim only. The background fills it (green at the corner), text sits on top.
    const px = decodePng(out.png);
    expect(Math.abs(px.width - 1011)).toBeLessThanOrEqual(1);
    expect(Math.abs(px.height - 638)).toBeLessThanOrEqual(1);
    expect([px.data[4 * (2 * px.width + 2)], px.data[4 * (2 * px.width + 2) + 1], px.data[4 * (2 * px.width + 2) + 2]]).toEqual([10, 120, 60]);
    expect(decodeQrFromPng(out.png)).toBe(URL_OK);
    // back side: second PNG and second PDF page, both with the 3 mm bleed
    expect(out.backPng).not.toBeNull();
    const backPx = decodePng(out.backPng!);
    expect(Math.abs(backPx.width - 1011)).toBeLessThanOrEqual(1);
    expect([backPx.data[4 * (2 * backPx.width + 2)], backPx.data[4 * (2 * backPx.width + 2) + 1], backPx.data[4 * (2 * backPx.width + 2) + 2]]).toEqual([0xfd, 0xe6, 0x8a]);
    const pages = pdfPages(out.pdf!);
    expect(pages).toHaveLength(2);
    for (const p of pages) {
      expect(Math.abs(p.widthMm - 91.6)).toBeLessThan(0.05);
      expect(Math.abs(p.heightMm - 60)).toBeLessThan(0.05);
    }
    // the bleed area of the PDF is filled with the background, and the QR in the PDF still decodes
    const pdfPng = decodePng(await rasterisePdf(out.pdf!, 'CR80_LANDSCAPE'));
    const at = (x: number, y: number): number[] => [0, 1, 2].map((k) => pdfPng.data[4 * (y * pdfPng.width + x) + k]!);
    expect(at(10, 10)).toEqual([10, 120, 60]); // 10 px = 0.85 mm: inside the 3 mm bleed, away from the raster's edge pixels
    expect(decodeQrFromPng(await rasterisePdf(out.pdf!, 'CR80_LANDSCAPE'))).toBe(URL_OK);
  }, 120_000);

  it('text shrinks to fit its box, then truncates with an ellipsis; nothing leaves its box', async () => {
    const long = 'Bartholomew Maximilian Featherstonehaugh-Cholmondeley the Third of Westminster';
    const t = cloneTemplate(BUILT_INS.find((x) => x.id === 'id-classic')!.template);
    const { out, html } = await draw(t, { data: { holderName: long } });
    expect(out.fit.shrunk).toBeGreaterThan(0);
    expect(html).toContain(long.slice(0, 20));
    // the name box of id-classic is 34 mm wide and holds two lines: it still fits, so something shrank but nothing was cut
    const t2 = cloneTemplate(t);
    for (const e of t2.front.elements) if (e.id === 'holder-name') (e as { maxLines: number }).maxLines = 1;
    const r2 = await draw(t2, { data: { holderName: long } });
    expect(r2.out.fit.truncated).toBeGreaterThan(0); // one line of 34 mm at >= 60 % of 11 pt cannot hold it: ellipsis
    expect(decodeQrFromPng(r2.out.png)).toBe(URL_OK);
  }, 120_000);

  it('holder names of 10, 25, 40 and 60 characters are never cut on any built-in ID layout (T-112)', async () => {
    const names = ['Ada Okafor', 'Abdikadir Abdi Ismail Hass', 'Abdikadir Abdi Ismail Hassan Mohamed Warsame', 'Maria Fernanda de los Angeles Gonzalez Rodriguez Perez Lopez'];
    expect(names.map((n) => n.length)).toEqual([10, 26, 44, 60]);
    for (const id of ['id-classic', 'id-band', 'id-portrait']) {
      const t = cloneTemplate(BUILT_INS.find((x) => x.id === id)!.template);
      for (const holderName of names) {
        const { out } = await draw(t, { data: { holderName } });
        expect(out.fit.truncated, `${id} ${holderName.length}`).toBe(0);
        expect(decodeQrFromPng(out.png), id).toBe(URL_OK);
      }
    }
  }, 300_000);

  it('page JavaScript is disabled: an inline <script>, an event handler and a fetch do not run (the fitter still does)', async () => {
    // Deliberately no CSP meta tag, so only the renderer's own switch stands between the document and its scripts.
    const html = `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;background:#ffffff}</style>
<script>document.documentElement.style.background='#ff0000';document.body.style.background='#ff0000';fetch('http://127.0.0.1:9/x')</script></head>
<body onload="document.body.style.background='#ff0000'"><img alt="" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" onerror="document.body.style.background='#ff0000'" onload="document.body.style.background='#ff0000'">
<div class="t" data-size="10" data-min="6" data-lines="1" data-list="0" style="width:20mm;height:5mm"><div class="tx one" style="white-space:nowrap">some text that is long enough to need shrinking here</div></div></body></html>`;
    const out = await renderer.render({ html, canvas: 'CR80_LANDSCAPE', bleedMm: 0, hasBack: false, pdf: false });
    const px = decodePng(out.png);
    const at = (x: number, y: number): number[] => [0, 1, 2].map((k) => px.data[4 * (y * px.width + x) + k]!);
    expect(at(px.width - 5, px.height - 5)).toEqual([255, 255, 255]); // nothing turned the page red
    expect(out.blockedRequests).toBe(0); // the script's fetch never happened
    expect(out.fit.shrunk).toBeGreaterThan(0); // the protocol-evaluated fitter ran regardless
  }, 60_000);

  it('a hostile template element cannot reach the network or add script', async () => {
    const t = cloneTemplate(BUILT_INS.find((x) => x.id === 'id-classic')!.template);
    const { html, out } = await draw(t, { data: { holderName: '<img src="http://127.0.0.1:9/x"><script>alert(1)</script>' } });
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toContain('<img src="http://');
    expect(out.blockedRequests).toBe(0);
  }, 60_000);
});
