// Chrome side of design.asset.process (T-076, ADR 0052 (d)). Rasterises one upload into a fresh PNG.
//
// Locked down like card.render (shared launcher: no network, host resolver blocked, sandbox on unless told otherwise),
// plus: every request is answered by request interception from memory on a fake origin (`asset.invalid`), nothing else is
// let through, and every document carries a CSP.
//  - Images and (already sanitised) SVG: JavaScript is DISABLED. The bytes are drawn by an <img> and screenshotted.
//  - PDF: the one place JavaScript is on, only for the bundled, pinned pdf.js harness below. Its inline script is allowed
//    by CSP hash and the two pdf.js modules by exact URL; the PDF itself is data, never script. Scripting, annotations,
//    forms and links are not rendered. pdf.js runs on the main thread (no worker) so no extra origin or URL is allowed.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CANVAS_SIZES_MM, type Canvas as CardDesignCanvas } from '@igaro/card-design';
import type { Browser, HTTPRequest, Page } from 'puppeteer-core';
import { launchLockedChrome, type ChromeOptions } from './chrome.js';
import type { Dimensions } from './design-asset-image.js';

export type RejectionCode =
  | 'IMAGE_INVALID' | 'IMAGE_TOO_LARGE' | 'SVG_INVALID' | 'SVG_UNSAFE'
  | 'PDF_INVALID' | 'PDF_ENCRYPTED' | 'PDF_TOO_COMPLEX' | 'ASSET_CONTAINS_QR';

/** A content failure with a FIXED code. Carries no parser text, ever. */
export class DesignAssetReject extends Error {
  constructor(readonly code: RejectionCode) {
    super(code);
    this.name = 'DesignAssetReject';
  }
}

export type Purpose = 'LOGO' | 'LOGO_DARK' | 'BACKGROUND';
export type Canvas = CardDesignCanvas;

const out300 = (c: Canvas, bleedMm: number, cellMm: number) => {
  const t = CANVAS_SIZES_MM[c];
  return {
    // 300 dpi, trim plus bleed on every side, rounded to whole pixels (CR80 landscape: 1082 x 709; A4: 3508 x 2480)
    width: Math.round(((t.width + 2 * bleedMm) / 25.4) * 300),
    height: Math.round(((t.height + 2 * bleedMm) / 25.4) * 300),
    trimWmm: t.width,
    trimHmm: t.height,
    bleedMm,
    cellMm,
  };
};

/** Output size in px at 300 dpi, including 3 mm bleed for CR80 (ADR 0052 (d)); trim size is what the grid covers. */
export const CANVAS_OUTPUT: Record<Canvas, { width: number; height: number; trimWmm: number; trimHmm: number; bleedMm: number; cellMm: number }> = {
  CR80_LANDSCAPE: out300('CR80_LANDSCAPE', 3, 1),
  CR80_PORTRAIT: out300('CR80_PORTRAIT', 3, 1),
  A4_LANDSCAPE: out300('A4_LANDSCAPE', 0, 2),
  A4_PORTRAIT: out300('A4_PORTRAIT', 0, 2),
};
export const LOGO_MAX_PX = 1200;

export type RenderInput =
  | { kind: 'raster'; mime: 'image/png' | 'image/jpeg' | 'image/webp'; bytes: Buffer; header: Dimensions; purpose: Purpose; canvas: Canvas | null }
  | { kind: 'svg'; svg: string; width: number; height: number; purpose: Purpose; canvas: Canvas | null }
  | { kind: 'pdf'; bytes: Buffer; canvas: Canvas };

export interface RenderOutput {
  png: Buffer;
  width: number;
  height: number;
}

export interface DesignAssetRenderer {
  /** Throws DesignAssetReject for content problems; any other error is an infrastructure failure (the job retries). */
  render(input: RenderInput): Promise<RenderOutput>;
}

export interface ChromeDesignOptions extends ChromeOptions {
  /** 30 s by default (ADR 0052): a PDF that takes longer is PDF_TOO_COMPLEX. Tests lower it. */
  pdfTimeoutMs?: number;
  /** Hard limit for an image or SVG render, 30 s by default. Tests lower it. */
  imageTimeoutMs?: number;
}

const ORIGIN = 'https://asset.invalid';
const PDF_MAX_PAGES = 100;
const PDF_MAX_PT = (1200 / 25.4) * 72; // 1200 mm

// --- pdf.js assets, loaded from the pinned dependency -------------------------------------------------------------

function findPackageDir(name: string): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 10; i++) {
    const p = join(dir, 'node_modules', name);
    if (existsSync(join(p, 'package.json'))) return p;
    dir = dirname(dir);
  }
  throw new Error(`${name} is not installed`);
}

interface PdfAssets {
  root: string;
  files: Map<string, { body: Buffer; type: string }>;
}
let pdfAssets: PdfAssets | undefined;
function pdfjsAssets(): PdfAssets {
  if (pdfAssets) return pdfAssets;
  const root = findPackageDir('pdfjs-dist');
  const read = (rel: string): Buffer => readFileSync(join(root, rel));
  const files = new Map<string, { body: Buffer; type: string }>();
  // The legacy build runs on older Chrome releases too; both modules are the pinned dependency, minified.
  files.set('/pdf.mjs', { body: read('legacy/build/pdf.min.mjs'), type: 'text/javascript' });
  files.set('/pdf.worker.mjs', { body: read('legacy/build/pdf.worker.min.mjs'), type: 'text/javascript' });
  pdfAssets = { root, files };
  return pdfAssets;
}

/** Serves a bundled pdf.js data file (CMap, font, wasm, ICC) from the allowed directories only. */
function pdfjsDataFile(path: string): { body: Buffer; type: string } | null {
  const m = /^\/(cmaps|standard_fonts|wasm|iccs)\/([A-Za-z0-9_-][A-Za-z0-9_.-]{0,99})$/.exec(path);
  if (!m) return null;
  const file = join(pdfjsAssets().root, m[1]!, m[2]!);
  if (!existsSync(file)) return null;
  return { body: readFileSync(file), type: m[2]!.endsWith('.wasm') ? 'application/wasm' : 'application/octet-stream' };
}

/** The ONLY script that runs in the whole job. It is a constant; its hash is in the page CSP. Parameters are JSON data. */
const HARNESS_SCRIPT = `
import * as pdfjs from '${ORIGIN}/pdf.mjs';
import * as worker from '${ORIGIN}/pdf.worker.mjs';
globalThis.pdfjsWorker = worker;
const P = JSON.parse(document.getElementById('p').textContent);
const fail = (code) => { window.__result = { error: code }; };
try {
  const task = pdfjs.getDocument({
    url: '${ORIGIN}/doc.pdf',
    cMapUrl: '${ORIGIN}/cmaps/', cMapPacked: true,
    standardFontDataUrl: '${ORIGIN}/standard_fonts/', wasmUrl: '${ORIGIN}/wasm/', iccUrl: '${ORIGIN}/iccs/',
    useSystemFonts: false, useWorkerFetch: false, isEvalSupported: false, enableXfa: false, disableWorkerRendering: true,
    disableRange: true, disableStream: true, disableAutoFetch: true, verbosity: 0,
  });
  const doc = await task.promise;
  if (doc.numPages > P.maxPages) { fail('PDF_TOO_COMPLEX'); }
  else {
    const page = await doc.getPage(1);
    const v1 = page.getViewport({ scale: 1 });
    if (!(v1.width > 0 && v1.height > 0)) { fail('PDF_INVALID'); }
    else if (v1.width > P.maxPt || v1.height > P.maxPt) { fail('PDF_TOO_COMPLEX'); }
    else {
      // cover-fit the page to the canvas (300 dpi output); render at the final resolution, centred
      const s = Math.max(P.w / v1.width, P.h / v1.height);
      const vp = page.getViewport({ scale: s });
      const canvas = document.getElementById('c');
      canvas.width = P.w; canvas.height = P.h;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, P.w, P.h);
      await page.render({
        canvasContext: ctx, viewport: vp, annotationMode: pdfjs.AnnotationMode.DISABLE,
        transform: [1, 0, 0, 1, (P.w - vp.width) / 2, (P.h - vp.height) / 2],
      }).promise;
      window.__result = { ok: true, pages: doc.numPages };
    }
  }
} catch (e) {
  const n = e && e.name;
  fail(n === 'PasswordException' ? 'PDF_ENCRYPTED' : 'PDF_INVALID');
}
`;
const HARNESS_HASH = createHash('sha256').update(HARNESS_SCRIPT, 'utf8').digest('base64');

const PDF_CSP = [
  "default-src 'none'",
  `script-src 'sha256-${HARNESS_HASH}' 'wasm-unsafe-eval' ${ORIGIN}/pdf.mjs ${ORIGIN}/pdf.worker.mjs`,
  `connect-src ${ORIGIN}/doc.pdf ${ORIGIN}/cmaps/ ${ORIGIN}/standard_fonts/ ${ORIGIN}/wasm/ ${ORIGIN}/iccs/`,
  "img-src blob: data:",
  "font-src blob: data:",
  "style-src 'unsafe-inline'",
  "worker-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
].join('; ');

const IMG_CSP = `default-src 'none'; img-src ${ORIGIN}/src; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'`;

export function pdfHarnessHtml(w: number, h: number): string {
  const params = JSON.stringify({ w, h, maxPages: PDF_MAX_PAGES, maxPt: PDF_MAX_PT });
  return (
    `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;background:#fff}canvas{display:block}</style></head>` +
    `<body><canvas id="c" width="${w}" height="${h}"></canvas>` +
    `<script type="application/json" id="p">${params}</script>` +
    `<script type="module">${HARNESS_SCRIPT}</script></body></html>`
  );
}

function imgHtml(css: string, bg: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;background:${bg}}img{display:block;${css}}</style></head><body><img src="${ORIGIN}/src" alt=""></body></html>`;
}

export class ChromeDesignAssetRenderer implements DesignAssetRenderer {
  constructor(private readonly opts: ChromeDesignOptions) {}

  async render(input: RenderInput): Promise<RenderOutput> {
    const timeout = this.opts.timeoutMs ?? 30_000;
    const pdfLimit = this.opts.pdfTimeoutMs ?? 30_000;
    const browser = await launchLockedChrome(this.opts, timeout);
    let timer: NodeJS.Timeout | undefined;
    try {
      const work = input.kind === 'pdf' ? this.renderPdf(browser, input, timeout) : this.renderImage(browser, input, timeout);
      // Hard wall-clock limit for every kind (the browser is killed in `finally`): a PDF is PDF_TOO_COMPLEX, an image or SVG
      // that takes this long is refused as unusable.
      const ms = input.kind === 'pdf' ? pdfLimit : (this.opts.imageTimeoutMs ?? 30_000);
      const onTimeout: RejectionCode = input.kind === 'pdf' ? 'PDF_TOO_COMPLEX' : input.kind === 'svg' ? 'SVG_INVALID' : 'IMAGE_INVALID';
      const limit = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new DesignAssetReject(onTimeout)), ms);
      });
      work.catch(() => undefined); // the race below reports it; do not leave an unhandled rejection after a timeout
      return await Promise.race([work, limit]);
    } finally {
      if (timer) clearTimeout(timer);
      // A runaway page is killed, not asked nicely.
      await Promise.race([browser.close(), new Promise((r) => setTimeout(r, 3000))]).catch(() => undefined);
      browser.process()?.kill('SIGKILL');
    }
  }

  private async newLockedPage(
    browser: Browser,
    timeout: number,
    routes: (req: HTTPRequest) => { status?: number; type: string; body: Buffer | string; csp?: string } | null,
    js: boolean,
  ): Promise<Page> {
    const page = await browser.newPage();
    page.setDefaultTimeout(timeout);
    await page.setJavaScriptEnabled(js);
    await page.setRequestInterception(true);
    page.on('request', (req) => {
      const u = req.url();
      const hit = u.startsWith(`${ORIGIN}/`) && req.method() === 'GET' ? routes(req) : null;
      if (hit) {
        void req.respond({
          status: hit.status ?? 200,
          contentType: hit.type,
          body: hit.body,
          headers: {
            'x-content-type-options': 'nosniff',
            'cache-control': 'no-store',
            ...(hit.csp ? { 'content-security-policy': hit.csp } : {}),
          },
        });
      } else {
        void req.abort('blockedbyclient');
      }
    });
    return page;
  }

  private async renderImage(browser: Browser, input: Exclude<RenderInput, { kind: 'pdf' }>, timeout: number): Promise<RenderOutput> {
    const isSvg = input.kind === 'svg';
    const bytes = isSvg ? Buffer.from(input.svg, 'utf8') : input.bytes;
    const mime = isSvg ? 'image/svg+xml' : input.mime;
    let html = '';
    const page = await this.newLockedPage(
      browser,
      timeout,
      (req) => {
        const p = new URL(req.url()).pathname;
        if (p === '/src') return { type: mime, body: bytes, csp: "default-src 'none'; style-src 'unsafe-inline'" };
        if (p === '/page') return { type: 'text/html; charset=utf-8', body: html, csp: IMG_CSP };
        return null;
      },
      false, // JavaScript stays off for every image and SVG
    );
    let natural: Dimensions;
    if (isSvg) {
      natural = { width: input.width, height: input.height };
    } else {
      // Measure with the DOM (no script): a broken or mismatched decode shows up as a different box than the header says.
      html = imgHtml('', '#fff');
      await page.goto(`${ORIGIN}/page`, { waitUntil: 'load', timeout });
      const box = await this.boxOfImg(page);
      const { width: hw, height: hh } = input.header;
      const same = (box.width === hw && box.height === hh) || (box.width === hh && box.height === hw); // EXIF rotation swaps
      if (!same) throw new DesignAssetReject('IMAGE_INVALID');
      natural = box;
    }

    let out: Dimensions;
    let css: string;
    let bg: string;
    let omitBackground: boolean;
    if (input.purpose === 'BACKGROUND') {
      const c = CANVAS_OUTPUT[input.canvas!];
      out = { width: c.width, height: c.height };
      css = `width:${out.width}px;height:${out.height}px;object-fit:cover;object-position:50% 50%`;
      bg = '#fff'; // backgrounds are flattened on white so luminance is defined everywhere
      omitBackground = false;
    } else {
      // Logos fit inside 1200x1200 keeping the aspect ratio. Rasters are never enlarged; vectors scale to the box.
      const s = Math.min(LOGO_MAX_PX / natural.width, LOGO_MAX_PX / natural.height, isSvg ? Infinity : 1);
      out = { width: Math.max(1, Math.round(natural.width * s)), height: Math.max(1, Math.round(natural.height * s)) };
      css = `width:${out.width}px;height:${out.height}px`;
      bg = 'transparent';
      omitBackground = true;
    }
    html = imgHtml(css, bg);
    await page.setViewport({ width: out.width, height: out.height, deviceScaleFactor: 1 });
    await page.goto(`${ORIGIN}/page`, { waitUntil: 'load', timeout });
    const png = Buffer.from(await page.screenshot({ type: 'png', omitBackground, clip: { x: 0, y: 0, width: out.width, height: out.height } }));
    return { png, width: out.width, height: out.height };
  }

  /** Box of the single <img> via CDP (works with JavaScript disabled). */
  private async boxOfImg(page: Page): Promise<Dimensions> {
    const cdp = await page.createCDPSession();
    try {
      await cdp.send('DOM.enable');
      const { root } = await cdp.send('DOM.getDocument', { depth: 0 });
      const { nodeId } = await cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector: 'img' });
      if (!nodeId) throw new DesignAssetReject('IMAGE_INVALID');
      const { model } = await cdp.send('DOM.getBoxModel', { nodeId });
      return { width: model.width, height: model.height };
    } catch (e) {
      if (e instanceof DesignAssetReject) throw e;
      throw new DesignAssetReject('IMAGE_INVALID');
    } finally {
      await cdp.detach().catch(() => undefined);
    }
  }

  private async renderPdf(browser: Browser, input: Extract<RenderInput, { kind: 'pdf' }>, timeout: number): Promise<RenderOutput> {
    const c = CANVAS_OUTPUT[input.canvas];
    const assets = pdfjsAssets();
    let crashed = false;
    const page = await this.newLockedPage(
      browser,
      timeout,
      (req) => {
        const p = new URL(req.url()).pathname;
        if (p === '/page') return { type: 'text/html; charset=utf-8', body: pdfHarnessHtml(c.width, c.height), csp: PDF_CSP };
        if (p === '/doc.pdf') return { type: 'application/pdf', body: input.bytes };
        const mod = assets.files.get(p);
        if (mod) return { type: mod.type, body: mod.body };
        const data = pdfjsDataFile(p);
        return data ? { type: data.type, body: data.body } : null;
      },
      true,
    );
    page.on('error', () => {
      crashed = true;
    });
    await page.setViewport({ width: c.width, height: c.height, deviceScaleFactor: 1 });
    try {
      await page.goto(`${ORIGIN}/page`, { waitUntil: 'load', timeout });
      const handle = await page.waitForFunction(() => (globalThis as unknown as { __result?: unknown }).__result, { timeout: 0, polling: 100 });
      const result = (await handle.jsonValue()) as { ok?: boolean; error?: string };
      if (result.error) throw new DesignAssetReject(result.error as RejectionCode);
      const png = Buffer.from(await page.screenshot({ type: 'png', clip: { x: 0, y: 0, width: c.width, height: c.height } }));
      return { png, width: c.width, height: c.height };
    } catch (e) {
      if (e instanceof DesignAssetReject) throw e;
      if (crashed) throw new DesignAssetReject('PDF_TOO_COMPLEX');
      throw e;
    }
  }
}
