// design.asset.process through REAL headless Chrome (T-076). Skipped when no Chrome executable exists, like the other
// Chrome tests. No external network is used: every request is answered from memory or refused.
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { findChrome } from './config.js';
import { launchLockedChrome } from './chrome.js';
import { processUpload, type Processed } from './design-asset.js';
import { decodePng } from './design-asset-image.js';
import { CANVAS_OUTPUT, ChromeDesignAssetRenderer, DesignAssetReject, type Canvas, type RejectionCode } from './design-asset-render.js';
import { buildPdf, encodePng, qrImage, solid } from './test-png.js';

const chrome = findChrome();
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

describe.skipIf(!chrome)('design.asset.process with headless Chrome', () => {
  // CI containers often lack user namespaces; only our own sanitised or decoded bytes are loaded, so this is safe here.
  const opts = { executablePath: chrome ?? '/nonexistent', noSandbox: process.env.CHROME_NO_SANDBOX !== 'false' };
  const renderer = new ChromeDesignAssetRenderer(opts);

  const run = (purpose: 'LOGO' | 'LOGO_DARK' | 'BACKGROUND', type: 'PNG' | 'JPEG' | 'WEBP' | 'SVG' | 'PDF', bytes: Buffer, canvas: Canvas | null = null, r = renderer): Promise<Processed> =>
    processUpload(r, { purpose, canvas, source_type: type }, bytes);
  const code = async (p: Promise<unknown>): Promise<string | undefined> => {
    try {
      await p;
      return undefined;
    } catch (e) {
      if (e instanceof DesignAssetReject) return e.code;
      throw e;
    }
  };

  /** A real JPEG made by Chrome, with an EXIF block (secret text) and trailing bytes added by hand. */
  let jpegWithExif: Buffer;
  beforeAll(async () => {
    const b = await launchLockedChrome(opts, 30_000);
    try {
      const p = await b.newPage();
      await p.setViewport({ width: 40, height: 20 });
      await p.setContent('<body style="margin:0"><div style="width:40px;height:20px;background:#3366cc"></div></body>');
      const jpg = Buffer.from(await p.screenshot({ type: 'jpeg', quality: 90 }));
      const exif = Buffer.from('Exif\0\0SECRET-GPS-AND-CAMERA-TEXT', 'latin1');
      const app1 = Buffer.concat([Buffer.from([0xff, 0xe1, (exif.length + 2) >> 8, (exif.length + 2) & 0xff]), exif]);
      jpegWithExif = Buffer.concat([jpg.subarray(0, 2), app1, jpg.subarray(2), Buffer.from('TRAILING-POLYGLOT-PAYLOAD')]);
    } finally {
      await b.close();
    }
  }, 60_000);

  describe('rasters', () => {
    it('re-encodes a PNG logo to a fresh PNG that fits inside 1200 x 1200 and is never enlarged', async () => {
      const small = await run('LOGO', 'PNG', solid(60, 30, [200, 20, 20]));
      expect(small.png.subarray(0, 8).equals(PNG_SIG)).toBe(true);
      expect([small.width, small.height]).toEqual([60, 30]);
      expect(small.grid).toBeNull();
      const big = await run('LOGO', 'PNG', solid(2400, 1200, [20, 20, 200]));
      expect([big.width, big.height]).toEqual([1200, 600]);
      const px = decodePng(big.png);
      expect([px.data[0], px.data[1], px.data[2]]).toEqual([20, 20, 200]);
    }, 60_000);

    it('keeps logo transparency', async () => {
      const t = await run('LOGO', 'PNG', encodePng(10, 10, (x) => (x < 5 ? [255, 0, 0, 255] : [0, 0, 0, 0])));
      const px = decodePng(t.png);
      expect(px.data[3]).toBe(255);
      expect(px.data[(9) * 4 + 3]).toBe(0);
    }, 60_000);

    it('strips EXIF and trailing bytes from a JPEG (the output is a new PNG)', async () => {
      const out = await run('LOGO', 'JPEG', jpegWithExif);
      expect(out.png.subarray(0, 8).equals(PNG_SIG)).toBe(true);
      expect([out.width, out.height]).toEqual([40, 20]);
      const text = out.png.toString('latin1');
      for (const s of ['SECRET', 'Exif', 'TRAILING', 'eXIf', 'tEXt', 'iTXt', 'zTXt']) expect(text).not.toContain(s);
      // the output hash is what is stored
      expect(createHash('sha256').update(out.png).digest('hex')).toMatch(/^[0-9a-f]{64}$/);
    }, 60_000);

    it('rejects an executable renamed .png and a truncated image with fixed codes', async () => {
      const exe = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(200, 1)]);
      expect(await code(run('LOGO', 'PNG', exe))).toBe('IMAGE_INVALID');
      const png = solid(300, 300, [1, 2, 3]);
      // valid header, chopped data: Chrome cannot show it, so the box is not the header size
      expect(await code(run('LOGO', 'PNG', png.subarray(0, 60)))).toBe('IMAGE_INVALID');
    }, 60_000);

    it('rejects an oversized raster before Chrome sees it', async () => {
      const big = solid(10, 10, [0, 0, 0]);
      big.writeUInt32BE(7000, 16); // header says 7000 wide (the CRC is not checked by the header read)
      expect(await code(run('LOGO', 'PNG', big))).toBe('IMAGE_TOO_LARGE');
    });
  });

  describe('backgrounds', () => {
    it.each(Object.keys(CANVAS_OUTPUT) as Canvas[])('cover-fits %s to its 300 dpi size', async (canvas) => {
      const o = CANVAS_OUTPUT[canvas];
      const r = await run('BACKGROUND', 'PNG', solid(100, 50, [10, 120, 60]), canvas);
      expect([r.width, r.height]).toEqual([o.width, o.height]);
      const img = decodePng(r.png);
      // cover: every pixel is the image colour (no letterbox), including the bleed
      for (const [x, y] of [[0, 0], [img.width - 1, img.height - 1], [Math.floor(img.width / 2), Math.floor(img.height / 2)]] as const) {
        const i = (y * img.width + x) * 4;
        expect([img.data[i], img.data[i + 1], img.data[i + 2]]).toEqual([10, 120, 60]);
      }
      expect(r.grid!.cellMm).toBe(canvas.startsWith('CR80') ? 1 : 2);
    }, 60_000);

    it('has the documented output sizes', () => {
      expect([CANVAS_OUTPUT.CR80_LANDSCAPE.width, CANVAS_OUTPUT.CR80_LANDSCAPE.height]).toEqual([1082, 709]);
      expect([CANVAS_OUTPUT.CR80_PORTRAIT.width, CANVAS_OUTPUT.CR80_PORTRAIT.height]).toEqual([709, 1082]);
      expect([CANVAS_OUTPUT.A4_LANDSCAPE.width, CANVAS_OUTPUT.A4_LANDSCAPE.height]).toEqual([3508, 2480]);
      expect([CANVAS_OUTPUT.A4_PORTRAIT.width, CANVAS_OUTPUT.A4_PORTRAIT.height]).toEqual([2480, 3508]);
    });

    it('writes a luminance grid from the trim box: a dark left half and a white right half', async () => {
      // 2 halves at the CR80 landscape output size so the cover fit is exact
      const o = CANVAS_OUTPUT.CR80_LANDSCAPE;
      const half = encodePng(o.width, o.height, (x) => (x < o.width / 2 ? [0, 0, 0, 255] : [255, 255, 255, 255]));
      const r = await run('BACKGROUND', 'PNG', half, 'CR80_LANDSCAPE');
      const g = r.grid!;
      expect([g.cellMm, g.cols, g.rows, g.min.length, g.max.length]).toEqual([1, 86, 54, 86 * 54, 86 * 54]);
      const at = (arr: number[], col: number, row: number): number => arr[row * g.cols + col]!;
      expect(at(g.max, 5, 5)).toBe(0); // dark side: even the brightest pixel is black
      expect(at(g.min, 80, 5)).toBe(10000); // white side
      expect(g.min.every((v) => v >= 0 && v <= 10000) && g.max.every((v) => Number.isInteger(v))).toBe(true);
    }, 60_000);

    it('rejects a background that contains a decodable QR code, and accepts one without', async () => {
      const o = CANVAS_OUTPUT.CR80_LANDSCAPE;
      expect(await code(run('BACKGROUND', 'PNG', qrImage(o.width, o.height, 'https://evil.example/pay', 8), 'CR80_LANDSCAPE'))).toBe('ASSET_CONTAINS_QR');
      expect(await code(run('BACKGROUND', 'PNG', solid(200, 100, [250, 250, 250]), 'CR80_LANDSCAPE'))).toBeUndefined();
    }, 120_000);
  });

  describe('SVG', () => {
    const svg = (body: string, attrs = 'width="100" height="50"'): Buffer =>
      Buffer.from(`<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" ${attrs}>${body}</svg>`);

    it('rasterises a safe SVG logo, scaling vectors up to the 1200 box', async () => {
      const r = await run('LOGO', 'SVG', svg('<rect width="100" height="50" fill="#ff0000"/>'));
      expect([r.width, r.height]).toEqual([1200, 600]);
      const px = decodePng(r.png);
      expect([px.data[0], px.data[1], px.data[2], px.data[3]]).toEqual([255, 0, 0, 255]);
    }, 60_000);

    it('fits an SVG background by cover', async () => {
      const r = await run('BACKGROUND', 'SVG', svg('<rect width="100" height="50" fill="#0000ff"/>'), 'A4_PORTRAIT');
      expect([r.width, r.height]).toEqual([2480, 3508]);
    }, 60_000);

    it('rejects hostile SVGs before Chrome and never makes a request', async () => {
      let hits = 0;
      const srv: Server = createServer((_q, res) => {
        hits += 1;
        res.end('x');
      });
      await new Promise<void>((ok) => srv.listen(0, '127.0.0.1', ok));
      const port = (srv.address() as { port: number }).port;
      try {
        const evil = svg(`<rect width="10" height="10" style="fill:url(http://127.0.0.1:${port}/a)"/>`);
        expect(await code(run('LOGO', 'SVG', evil))).toBe('SVG_UNSAFE');
        // a safe SVG that merely mentions an address as text is allowed and loads nothing
        const ok = svg(`<text x="1" y="10">http://127.0.0.1:${port}/ ok</text>`);
        await run('LOGO', 'SVG', ok);
        expect(hits).toBe(0);
      } finally {
        await new Promise((r) => srv.close(r));
      }
    }, 60_000);
  });

  it('has a hard time limit for images and SVGs too (fixed codes, browser killed)', async () => {
    const slow = new ChromeDesignAssetRenderer({ ...opts, imageTimeoutMs: 1 });
    expect(await code(run('LOGO', 'PNG', solid(20, 20, [1, 2, 3]), null, slow))).toBe('IMAGE_INVALID');
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>');
    expect(await code(run('LOGO', 'SVG', svg, null, slow))).toBe('SVG_INVALID');
  }, 60_000);

  describe('PDF', () => {
    it('renders page 1 at the canvas size and ignores a second page', async () => {
      const r = await run('BACKGROUND', 'PDF', buildPdf({ width: 841.89, height: 595.28, pages: 3, rgb: [0.9, 0.1, 0.1] }), 'A4_LANDSCAPE');
      expect([r.width, r.height]).toEqual([3508, 2480]);
      const px = decodePng(r.png);
      const i = (10 * px.width + 10) * 4; // outside the white inner rectangle: the page colour
      expect(px.data[i]).toBeGreaterThan(200);
      expect(px.data[i + 1]).toBeLessThan(60);
      const mid = ((px.height >> 1) * px.width + (px.width >> 1)) * 4; // inside the white rectangle
      expect([px.data[mid], px.data[mid + 1], px.data[mid + 2]]).toEqual([255, 255, 255]);
    }, 120_000);

    it('never runs PDF JavaScript and still renders (the PDF is data)', async () => {
      const r = await run('BACKGROUND', 'PDF', buildPdf({ javascript: true, width: 242.6, height: 153 }), 'CR80_LANDSCAPE');
      expect([r.width, r.height]).toEqual([1082, 709]);
    }, 120_000);

    it('rejects an encrypted PDF, too many pages, a giant page and garbage with fixed codes', async () => {
      expect(await code(run('BACKGROUND', 'PDF', buildPdf({ encrypt: true }), 'A4_LANDSCAPE'))).toBe('PDF_ENCRYPTED');
      expect(await code(run('BACKGROUND', 'PDF', buildPdf({ pages: 101, width: 100, height: 100 }), 'A4_LANDSCAPE'))).toBe('PDF_TOO_COMPLEX');
      expect(await code(run('BACKGROUND', 'PDF', buildPdf({ width: 5000, height: 5000 }), 'A4_LANDSCAPE'))).toBe('PDF_TOO_COMPLEX');
      expect(await code(run('BACKGROUND', 'PDF', Buffer.from('%PDF-1.4\nthis is not a pdf at all\n'), 'A4_LANDSCAPE'))).toBe('PDF_INVALID');
    }, 240_000);

    it('stops at the time limit with PDF_TOO_COMPLEX', async () => {
      const fast = new ChromeDesignAssetRenderer({ ...opts, pdfTimeoutMs: 1 });
      expect(await code(run('BACKGROUND', 'PDF', buildPdf(), 'A4_LANDSCAPE', fast))).toBe('PDF_TOO_COMPLEX');
    }, 60_000);
  });

  afterAll(() => undefined);
});

export type { RejectionCode };
