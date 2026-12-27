// Text fitter through REAL headless Chrome (T-148 A): the six built-in layouts in all ten fonts, with and without a
// logo, with an ordinary and a long ID number. One browser for every combination. Fractional widths are measured, so a
// text 76.16 px wide in a 75.58 px box is shrunk (before the fix it counted as fitting and CSS cut it with an ellipsis).
// Skipped when no Chrome executable exists (the PR must then say the Chrome tests did not run).
import { describe, expect, it } from 'vitest';
import { BUILT_INS, FONT_IDS, type CardTheme } from '@igaro/card-design';
import { composeCardHtml } from './card-compose.js';
import type { DesignImages } from './card-design-html.js';
import { FIT_SCRIPT } from './card-design-html.js';
import { launchLockedChrome } from './chrome.js';
import { findChrome } from './config.js';
import { createFontLoader } from './card-fonts.js';
import { TEST_CHROME_TIMEOUT_MS } from './chrome-test-util.js';
import { solid } from './test-png.js';

const chrome = findChrome();
const URL_OK = 'https://verify.igaro.app/v/AbCdEfGhIjKlMnOpQrStUv';
const theme: CardTheme = {
  primaryColor: '#1d4ed8',
  secondaryColor: '#0f172a',
  accentColor: '#b45309',
  textColor: '#111111',
  backgroundColor: '#ffffff',
  headingFont: 'noto-sans',
  bodyFont: 'noto-sans',
};
const base = {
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
const photo = { mime: 'image/png' as const, bytes: solid(40, 50, [200, 30, 30]) };
const logo = { mime: 'image/png' as const, bytes: solid(40, 40, [30, 30, 200]) };

// Independent measurement after the fitter ran: single-line text boxes whose real text is wider than the box.
const OVERFLOW_SCRIPT = `(() => {
  let n = 0;
  for (const el of document.querySelectorAll('.t')) {
    const tx = el.firstElementChild;
    if (!tx || el.dataset.list === '1' || el.dataset.name === '1' || parseInt(el.dataset.lines, 10) > 1) continue;
    const r = document.createRange(); r.selectNodeContents(tx);
    const cs = getComputedStyle(tx);
    const box = tx.getBoundingClientRect().width - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
    if (r.getBoundingClientRect().width > box + 0.01) n++;
  }
  return n;
})()`;

describe.skipIf(!chrome)('text fitter with headless Chrome (T-148)', () => {
  it('no text is cut without being counted, and ordinary values are never cut', async () => {
    const fonts = createFontLoader({});
    const browser = await launchLockedChrome(
      { executablePath: chrome ?? '/nonexistent', noSandbox: process.env.CHROME_NO_SANDBOX !== 'false', timeoutMs: TEST_CHROME_TIMEOUT_MS },
      TEST_CHROME_TIMEOUT_MS,
    );
    try {
      const page = await browser.newPage();
      await page.setViewport({ width: 1200, height: 900, deviceScaleFactor: 1 });
      const cdp = await page.createCDPSession();
      const ev = async (expression: string): Promise<unknown> => (await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })).result.value;
      const bad: string[] = [];
      let combos = 0;
      for (const b of BUILT_INS) {
        for (const font of FONT_IDS) {
          for (const withLogo of [false, true]) {
            for (const long of [false, true]) {
              const images: DesignImages = { logo: withLogo ? logo : null, logoDark: null, photo, frontBg: null, backBg: null };
              const { html } = composeCardHtml({
                template: b.template,
                theme: { ...theme, headingFont: font, bodyFont: font },
                data: { ...base, idNumber: long ? 'STU-2026-0000000000123456' : base.idNumber },
                verifyUrl: URL_OK,
                images,
                bleedMm: 0,
                fonts,
              });
              await page.setContent(html, { waitUntil: 'load' });
              const fit = (await ev(FIT_SCRIPT)) as { shrunk: number; truncated: number };
              const overflowing = (await ev(OVERFLOW_SCRIPT)) as number;
              combos++;
              const tag = `${b.id}/${font}/${withLogo ? 'logo' : 'nologo'}/${long ? 'long' : 'ordinary'}`;
              if (overflowing > fit.truncated) bad.push(`${tag}: ${overflowing} cut, ${fit.truncated} counted`);
              if (!long && fit.truncated > 0) bad.push(`${tag}: ordinary values truncated (${fit.truncated})`);
            }
          }
        }
      }
      expect(combos).toBe(BUILT_INS.length * FONT_IDS.length * 4);
      expect(bad).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 600_000);
});
