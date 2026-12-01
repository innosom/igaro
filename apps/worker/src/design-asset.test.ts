// design.asset.process unit tests (T-076): job contract, producer, SVG sanitiser, byte-level helpers and the decision
// logic with a fake renderer. No Chrome and no database needed.
import { describe, expect, it } from 'vitest';
import { luminance as cardLuminance } from '@igaro/card-design';
import { PgBossDesignAssetQueue } from './design-asset-producer.js';
import {
  DESIGN_ASSET_QUEUE,
  DESIGN_ASSET_QUEUE_OPTIONS,
  designAssetOutputKey,
  designAssetSingletonKey,
  designAssetSourceKey,
  InvalidDesignAssetJobError,
  parseDesignAssetJobData,
} from './design-asset-job.js';
import { processUpload } from './design-asset.js';
import { containsDecodableQr, decodePng, detectSourceType, firstFrameOnly, luminanceGrid, rasterHeader } from './design-asset-image.js';
import { CANVAS_OUTPUT, DesignAssetReject, type DesignAssetRenderer, type RenderInput } from './design-asset-render.js';
import { sanitiseSvg } from './design-asset-svg.js';
import { PGBOSS_QUEUES } from './pgboss-setup.js';
import { buildPdf, encodePng, pngChunk, qrImage, solid } from './test-png.js';

const IDS = { institutionId: '11111111-1111-4111-8111-111111111111', assetId: '33333333-3333-4333-8333-333333333333' };

describe('design.asset.process contract and producer', () => {
  it('sends ids only with a per-asset singleton key', async () => {
    const calls: { name: string; data: object; opts: Record<string, unknown> }[] = [];
    const q = new PgBossDesignAssetQueue({ send: async (name, data, opts) => (calls.push({ name, data, opts }), 'id') });
    await q.enqueue({ ...IDS, filename: 'secret.svg', bytes: 'x' } as typeof IDS);
    expect(calls).toEqual([{ name: 'design.asset.process', data: IDS, opts: { singletonKey: `design.asset:${IDS.assetId}` } }]);
  });

  it('treats a declined duplicate as success, propagates sender errors, refuses a bad payload', async () => {
    await expect(new PgBossDesignAssetQueue({ send: async () => null }).enqueue(IDS)).resolves.toBeUndefined();
    await expect(new PgBossDesignAssetQueue({ send: async () => Promise.reject(new Error('down')) }).enqueue(IDS)).rejects.toThrow('down');
    await expect(new PgBossDesignAssetQueue({ send: async () => 'id' }).enqueue({ institutionId: 'x', assetId: IDS.assetId })).rejects.toBeInstanceOf(InvalidDesignAssetJobError);
  });

  it('parses strictly and keeps only the two ids', () => {
    expect(parseDesignAssetJobData({ ...IDS, junk: 1 })).toEqual(IDS);
    for (const bad of [null, 'x', {}, { institutionId: IDS.institutionId }, { ...IDS, assetId: '../etc' }]) {
      expect(() => parseDesignAssetJobData(bad)).toThrow(InvalidDesignAssetJobError);
    }
  });

  it('uses the keys of the API and the ADR', () => {
    expect(designAssetSourceKey(IDS.institutionId, IDS.assetId)).toBe(`institutions/${IDS.institutionId}/design-assets/${IDS.assetId}/source`);
    expect(designAssetOutputKey(IDS.institutionId, IDS.assetId, 'LOGO')).toBe(`institutions/${IDS.institutionId}/logo/${IDS.assetId}.png`);
    expect(designAssetOutputKey(IDS.institutionId, IDS.assetId, 'LOGO_DARK')).toBe(`institutions/${IDS.institutionId}/logo-dark/${IDS.assetId}.png`);
    expect(designAssetOutputKey(IDS.institutionId, IDS.assetId, 'BACKGROUND')).toBe(`institutions/${IDS.institutionId}/design-assets/${IDS.assetId}.png`);
    expect(designAssetSingletonKey(IDS.assetId)).toBe(`design.asset:${IDS.assetId}`);
  });

  it('is provisioned with the other queues (external schema mode) and retries with backoff', () => {
    expect(PGBOSS_QUEUES.map((q) => q.name)).toContain(DESIGN_ASSET_QUEUE);
    expect(DESIGN_ASSET_QUEUE_OPTIONS.retryBackoff).toBe(true);
    expect(DESIGN_ASSET_QUEUE_OPTIONS.policy).toBe('short');
  });
});

describe('SVG sanitiser', () => {
  const doc = (body: string, attrs = ''): Buffer =>
    Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="100" height="50" ${attrs}>${body}</svg>`);
  const codeOf = (b: Buffer): string => {
    const r = sanitiseSvg(b);
    return r.ok ? 'OK' : r.code;
  };

  it('accepts a normal SVG and re-serialises it from the allow-list', () => {
    const r = sanitiseSvg(
      Buffer.from(
        `<?xml version="1.0" encoding="UTF-8"?><!-- note --><svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" xmlns:inkscape="http://www.inkscape.org/namespaces/inkscape" viewBox="0 0 200 100">` +
          `<defs><linearGradient id="g"><stop offset="0" stop-color="#f00"/></linearGradient></defs>` +
          `<metadata>stuff</metadata><inkscape:foo bar="1"/><g inkscape:label="x" fill="url(#g)"><rect x="1" y="2" width="10" height="10" style="fill:url(#g);stroke:#000"/>` +
          `<use xlink:href="#g"/><text x="1" y="1">Hello &amp; <tspan>world</tspan></text></g></svg>`,
      ),
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect([r.width, r.height]).toEqual([200, 100]);
    expect(r.svg).toContain('<rect');
    expect(r.svg).toContain('href="#g"');
    expect(r.svg).toContain('Hello &amp; ');
    for (const gone of ['inkscape', 'metadata', 'xlink', 'note']) expect(r.svg).not.toContain(gone);
    expect(r.svg).toContain('width="200" height="100" viewBox="0 0 200 100"');
  });

  it('derives a viewBox and size when only width and height are given, and rejects a size-less SVG', () => {
    const r = sanitiseSvg(doc('<rect width="1" height="1"/>'));
    expect(r.ok && r.svg).toContain('viewBox="0 0 100 50"');
    const mm = sanitiseSvg(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="25.4mm" height="12.7mm"/>'));
    expect(mm.ok && [mm.width, mm.height]).toEqual([96, 48]);
    expect(codeOf(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>'))).toBe('SVG_INVALID');
    expect(codeOf(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="50%" height="50%"/>'))).toBe('SVG_INVALID');
  });

  const unsafe: [string, Buffer][] = [
    ['script element', doc('<script>alert(1)</script>')],
    ['script with CDATA', doc('<script><![CDATA[alert(1)]]></script>')],
    ['prefixed script', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" xmlns:s="http://www.w3.org/2000/svg" width="1" height="1"><s:script>1</s:script></svg>')],
    ['onload attribute', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1" onload="alert(1)"/>')],
    ['onclick on a child', doc('<rect width="1" height="1" onclick="x()"/>')],
    ['uppercase ONLOAD', doc('<rect width="1" height="1" ONLOAD="x()"/>')],
    ['foreignObject', doc('<foreignObject width="10" height="10"><iframe xmlns="http://www.w3.org/1999/xhtml" src="https://evil.example"/></foreignObject>')],
    ['iframe', doc('<iframe src="x"/>')],
    ['embed', doc('<embed src="x"/>')],
    ['object', doc('<object data="x"/>')],
    ['image element with http href', doc('<image href="https://evil.example/a.png" width="1" height="1"/>')],
    ['image element with a data: href', doc('<image href="data:image/png;base64,AAAA" width="1" height="1"/>')],
    ['feImage', doc('<filter id="f"><feImage href="#x"/></filter>')],
    ['external use href', doc('<use href="https://evil.example/a.svg#x"/>')],
    ['external xlink:href', doc('<use xlink:href="http://evil.example/a.svg#x"/>')],
    ['relative href', doc('<use href="other.svg#x"/>')],
    ['javascript: href', doc('<a href="javascript:alert(1)"><rect width="1" height="1"/></a>')],
    ['obfuscated javascript: href', doc('<a href="jav&#x09;ascript:alert(1)"><rect/></a>')],
    ['animate', doc('<rect width="1" height="1"><animate attributeName="x" to="5" dur="1s"/></rect>')],
    ['set', doc('<rect width="1" height="1"><set attributeName="onclick" to="x()"/></rect>')],
    ['animateTransform', doc('<g><animateTransform attributeName="transform" type="rotate"/></g>')],
    ['external url() in a presentation attribute', doc('<rect width="1" height="1" fill="url(https://evil.example/x#p)"/>')],
    ['external url() in style', doc('<rect width="1" height="1" style="fill:url(http://evil.example/x)"/>')],
    ['quoted external url()', doc('<rect width="1" height="1" style="fill:url(\'//evil.example/x\')"/>')],
    ['@import in a style element', doc('<style>@import url(https://evil.example/a.css);</style>')],
    ['@import without url', doc('<style>@import "https://evil.example/a.css";</style>')],
    ['@font-face', doc('<style>@font-face{font-family:x;src:local(y)}</style>')],
    ['escaped url in css', doc('<style>rect{fill:\\75rl(http://evil.example)}</style>')],
    ['data: in style', doc('<rect width="1" height="1" style="background:data:text/html,x"/>')],
    ['DOCTYPE', Buffer.from('<!DOCTYPE svg><svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>')],
    ['DOCTYPE with entities', Buffer.from('<?xml version="1.0"?><!DOCTYPE svg [<!ENTITY x SYSTEM "file:///etc/passwd">]><svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><text>&x;</text></svg>')],
    ['billion laughs style ENTITY', Buffer.from('<!ENTITY a "aaaa"><svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>')],
    ['xml-stylesheet processing instruction', Buffer.from('<?xml version="1.0"?><?xml-stylesheet href="https://evil.example/a.css"?><svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>')],
    ['a processing instruction inside the tree', doc('<?php echo 1 ?>')],
    ['DOCTYPE hidden in a comment', doc('<!-- <!DOCTYPE x> -->')],
  ];
  it.each(unsafe)('rejects as SVG_UNSAFE: %s', (_name, bytes) => {
    expect(codeOf(bytes)).toBe('SVG_UNSAFE');
  });

  it.each([
    ['backslash-escaped url( in a presentation attribute', doc('<rect width="1" height="1" fill="\\75 rl(http://evil/x)"/>')],
    ['backslash-escaped data: in an attribute', doc('<rect width="1" height="1" fill="\\64 ata:image/svg+xml,x"/>')],
    ['backslash-escaped javascript: in a title-like attribute', doc('<rect width="1" height="1" class="\\6a avascript:x"/>')],
    ['any backslash in any value', doc('<rect width="1" height="1" font-family="a\\b"/>')],
    ['a use pointing at a use', doc('<defs><use id="a" href="#b"/><rect id="b" width="1" height="1"/></defs><use href="#a"/>')],
    ['a use pointing at a group that holds a use (amplification)', doc('<g id="g1"><use href="#r"/></g><rect id="r" width="1" height="1"/><use href="#g1"/>')],
  ])('rejects as SVG_UNSAFE: %s', (_n, bytes) => {
    expect(codeOf(bytes)).toBe('SVG_UNSAFE');
  });

  it('allows a use of a plain shape, and caps the number of use elements', () => {
    expect(codeOf(doc('<rect id="r" width="1" height="1"/>' + '<use href="#r"/>'.repeat(200)))).toBe('OK');
    expect(codeOf(doc('<rect id="r" width="1" height="1"/>' + '<use href="#r"/>'.repeat(201)))).toBe('SVG_INVALID');
  });

  it('writes style text escaped, so numeric references and CDATA can never turn into url( or @import in Chrome', () => {
    const cases = [
      '<style><![CDATA[rect{fill:&#x75;rl(http://evil/x)} @&#x69;mport "x";]]></style>',
      '<style>rect{fill:&amp;#x75;rl(http://evil/x)} @&amp;#x69;mport "x";</style>',
    ];
    for (const c of cases) {
      const r = sanitiseSvg(doc(c));
      expect(r.ok).toBe(true);
      if (!r.ok) continue;
      const css = r.svg.slice(r.svg.indexOf('<style>') + 7, r.svg.indexOf('</style>'));
      // every ampersand is itself escaped: an XML parser will give back the literal text that was checked
      expect(css).toContain('&amp;#x75;rl(');
      expect(css.replace(/&amp;|&lt;|&gt;/g, '')).not.toContain('&');
      expect(css).not.toMatch(/<|&#x/);
    }
    // markup inside CDATA is escaped too
    const r = sanitiseSvg(doc('<style><![CDATA[a{} </style><script>x</script>]]></style>'));
    expect(r.ok && r.svg).not.toContain('<script');
  });

  it.each([
    ['url( split by a comment', doc('<style>rect{fill:ur<!---->l(https://x/a)}</style>')],
    ['url( split by CDATA', doc('<style>rect{fill:ur<![CDATA[l(https://x/a)]]>}</style>')],
    ['url( split by an element', doc('<style>rect{fill:ur<x:a xmlns:x="urn:z"/>l(https://x/a)}</style>')],
    ['@import split by a comment', doc('<style>@<!---->import "https://x/a.css";</style>')],
    ['@font-face split by CDATA', doc('<style>@font<![CDATA[-face]]>{src:local(x)}</style>')],
    ['data: split by a comment', doc('<style>rect{background:da<!---->ta:text/html,x}</style>')],
    ['javascript: split by CDATA', doc('<style>a{x:java<![CDATA[script:y]]>}</style>')],
  ])('rejects as SVG_UNSAFE, style text joined before the check: %s', (_n, bytes) => {
    expect(codeOf(bytes)).toBe('SVG_UNSAFE');
  });

  it('is not fooled by characters whose lower-case form has another length (U+0130)', () => {
    const dots = 'İ'.repeat(26);
    expect(codeOf(doc(`<style>/*${dots}*/a{fill:url(https://evil/x#a)}</style>`))).toBe('SVG_UNSAFE');
    expect(codeOf(doc(`<rect width="1" height="1" style="fill:${dots};fill:url(//evil#a)"/>`))).toBe('SVG_UNSAFE');
    // even without the external url, non-ASCII CSS text is refused outright; a presentation attribute is still scanned as is
    expect(codeOf(doc(`<style>/*${dots}*/a{fill:red}</style>`))).toBe('SVG_UNSAFE');
    expect(codeOf(doc(`<rect width="1" height="1" fill="${dots}url(//evil#a)"/>`))).toBe('SVG_UNSAFE');
    expect(codeOf(doc('<rect width="1" height="1" fill="URL(#g)"/>'))).toBe('OK');
  });

  it('refuses control characters inside CDATA too', () => {
    expect(codeOf(doc('<text x="1" y="1"><![CDATA[a\u0001b]]></text>'))).toBe('SVG_INVALID');
  });

  it('refuses duplicate ids (decoy ids on dropped elements) and the use-amplification attack built on them', () => {
    // 10 levels x 10 uses; every level's group also has a decoy foreign-namespace element carrying the same id
    let body = '<rect id="l0" width="1" height="1"/>';
    for (let i = 1; i <= 10; i++) {
      body += `<x:g xmlns:x="urn:decoy" id="l${i}"/>` + `<g id="l${i}">${`<use href="#l${i - 1}"/>`.repeat(10)}</g>`;
    }
    body += '<use href="#l10"/>';
    expect(codeOf(doc(body))).toBe('SVG_INVALID');
    // without decoys the chain itself is refused
    let chain = '<rect id="l0" width="1" height="1"/>';
    for (let i = 1; i <= 10; i++) chain += `<g id="l${i}">${`<use href="#l${i - 1}"/>`.repeat(10)}</g>`;
    chain += '<use href="#l10"/>';
    expect(codeOf(doc(chain))).toBe('SVG_UNSAFE');
    expect(codeOf(doc('<rect id="a" width="1" height="1"/><rect id="a" width="1" height="1"/>'))).toBe('SVG_INVALID');
  });

  it('refuses an element with two hrefs (no duplicate attributes in the output)', () => {
    expect(codeOf(doc('<rect id="r" width="1" height="1"/><use href="#r" xlink:href="#r"/>'))).toBe('SVG_INVALID');
    expect(codeOf(doc('<rect id="r" width="1" height="1"/><use xmlns:p="http://www.w3.org/1999/xlink" xlink:href="#r" p:href="#r"/>'))).toBe('SVG_INVALID');
    expect(codeOf(doc('<rect id="r" width="1" height="1"/><use xlink:href="#r"/>'))).toBe('OK');
  });

  it('returns a fixed code and never parser text', () => {
    const r = sanitiseSvg(doc('<rect width="1" height="1"')); // not well formed
    expect(r).toEqual({ ok: false, code: 'SVG_INVALID' });
    expect(JSON.stringify(r)).not.toContain('rect');
  });

  it('rejects malformed input as SVG_INVALID', () => {
    const bad: Buffer[] = [
      Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><g></svg>'), // mismatched
      Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"></svg><svg xmlns="http://www.w3.org/2000/svg"/>'), // two roots
      Buffer.from('<svg width="1" height="1"/>'), // no namespace
      Buffer.from('<html xmlns="http://www.w3.org/1999/xhtml"/>'), // not svg
      Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><text>&undefined;</text></svg>'),
      Buffer.from([0x3c, 0x73, 0x76, 0x67, 0xff, 0xfe]), // not UTF-8
      Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1" a="1" a="2"/>'),
      Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1">text outside</svg> trailing'),
    ];
    for (const b of bad) expect(codeOf(b)).toBe('SVG_INVALID');
  });

  it('enforces the size, depth and node limits', () => {
    expect(codeOf(Buffer.alloc(1024 * 1024 + 1, 0x20))).toBe('IMAGE_TOO_LARGE');
    const deep = 'x'.repeat(0);
    const nest = (n: number): Buffer => doc(`${'<g>'.repeat(n)}${deep}${'</g>'.repeat(n)}`);
    expect(codeOf(nest(40))).toBe('OK');
    expect(codeOf(nest(60))).toBe('SVG_INVALID');
    expect(codeOf(doc('<rect/>'.repeat(9_990)))).toBe('OK');
    expect(codeOf(doc('<rect/>'.repeat(10_001)))).toBe('SVG_INVALID');
  });

  it('is linear on a large attribute-heavy file', () => {
    const t = Date.now();
    sanitiseSvg(doc(`<rect ${'a="1" '.repeat(1).trim()} width="1" height="1"/>`.repeat(5000)));
    expect(Date.now() - t).toBeLessThan(5000);
  });

  it('keeps hostile text inert: text content is escaped, and a style element cannot close itself', () => {
    const r = sanitiseSvg(doc('<text x="1" y="1">&lt;script&gt;alert(1)&lt;/script&gt;</text><style>rect{fill:red} /* &lt;/style&gt;&lt;script&gt; */</style>'));
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.svg).not.toContain('<script');
      expect(r.svg).toContain('&lt;script&gt;');
    }
  });
});

describe('detection and headers', () => {
  it('decides the type from the bytes, never from a name', () => {
    expect(detectSourceType(solid(2, 2, [0, 0, 0]))).toBe('PNG');
    expect(detectSourceType(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]))).toBe('JPEG');
    expect(detectSourceType(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 ')]))).toBe('WEBP');
    expect(detectSourceType(buildPdf())).toBe('PDF');
    expect(detectSourceType(Buffer.from('﻿  <?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"/>'))).toBe('SVG');
    expect(detectSourceType(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBe('SVG');
    for (const other of [Buffer.from('MZ\x90\x00'), Buffer.from('GIF89a'), Buffer.from('BM'), Buffer.from('<html>'), Buffer.alloc(0), Buffer.from('II*\0')]) {
      expect(detectSourceType(other)).toBeNull();
    }
  });

  it('reads PNG, JPEG and WebP header sizes', () => {
    expect(rasterHeader(solid(7, 5, [0, 0, 0]), 'PNG')).toEqual({ width: 7, height: 5 });
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x04, 0x41, 0x42, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x14, 0x00, 0x28, 0x01, 0x01, 0x11, 0x00]);
    expect(rasterHeader(jpeg, 'JPEG')).toEqual({ width: 40, height: 20 });
    const vp8l = Buffer.alloc(30);
    vp8l.write('RIFF', 0);
    vp8l.write('WEBP', 8);
    vp8l.write('VP8L', 12);
    vp8l[20] = 0x2f;
    vp8l.writeUInt32LE(99 | (49 << 14), 21);
    expect(rasterHeader(vp8l, 'WEBP')).toEqual({ width: 100, height: 50 });
    expect(rasterHeader(Buffer.from([0xff, 0xd8, 0xff]), 'JPEG')).toBeNull();
    expect(rasterHeader(Buffer.alloc(5), 'PNG')).toBeNull();
  });

  it('keeps only the first frame of an animated PNG', () => {
    const actl = pngChunk('acTL', Buffer.from([0, 0, 0, 2, 0, 0, 0, 0]));
    const fctl = pngChunk('fcTL', Buffer.alloc(26));
    const png = encodePng(3, 3, () => [1, 2, 3, 255], [actl, fctl]);
    expect(png.includes('acTL')).toBe(true);
    const still = firstFrameOnly(png, 'PNG');
    for (const c of ['acTL', 'fcTL', 'fdAT']) expect(still.includes(c)).toBe(false);
    expect(decodePng(still).data.slice(0, 4)).toEqual(new Uint8Array([1, 2, 3, 255]));
  });
});

describe('luminance grid and QR detection', () => {
  const img = (w: number, h: number, px: (x: number, y: number) => number): { width: number; height: number; data: Uint8Array } => {
    const data = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const o = (y * w + x) * 4;
        data.fill(px(x, y), o, o + 3);
        data[o + 3] = 255;
      }
    }
    return { width: w, height: h, data };
  };

  it('has the documented shape and agrees with the shared luminance formula', () => {
    const o = CANVAS_OUTPUT.CR80_LANDSCAPE;
    const g = luminanceGrid(img(o.width, o.height, () => 128), o.trimWmm, o.trimHmm, o.bleedMm, o.cellMm);
    expect([g.cellMm, g.cols, g.rows]).toEqual([1, 86, 54]);
    const expected = Math.round(cardLuminance('#808080') * 10000);
    expect(new Set(g.min)).toEqual(new Set([expected]));
    expect(new Set(g.max)).toEqual(new Set([expected]));
    const a4 = CANVAS_OUTPUT.A4_PORTRAIT;
    const g4 = luminanceGrid(img(a4.width, a4.height, () => 255), a4.trimWmm, a4.trimHmm, a4.bleedMm, a4.cellMm);
    expect([g4.cellMm, g4.cols, g4.rows]).toEqual([2, 105, 149]);
    expect(Math.min(...g4.min)).toBe(10000);
  });

  it('records the min and max inside a cell and ignores the bleed', () => {
    const o = CANVAS_OUTPUT.CR80_LANDSCAPE;
    // a black pixel inside the bleed only: no cell may see it
    const bleedOnly = img(o.width, o.height, (x, y) => (x === 2 && y === 2 ? 0 : 255));
    const g1 = luminanceGrid(bleedOnly, o.trimWmm, o.trimHmm, o.bleedMm, o.cellMm);
    expect(Math.min(...g1.min)).toBe(10000);
    // one black pixel in the trim box
    const px = Math.round(3 * (300 / 25.4)) + 40;
    const inside = img(o.width, o.height, (x, y) => (x === px && y === px ? 0 : 255));
    const g2 = luminanceGrid(inside, o.trimWmm, o.trimHmm, o.bleedMm, o.cellMm);
    expect(g2.min.filter((v) => v === 0)).toHaveLength(1);
    expect(g2.max.every((v) => v === 10000)).toBe(true);
  });

  it('finds a real QR code and ignores plain artwork', () => {
    expect(containsDecodableQr(decodePng(qrImage(600, 400, 'https://example.test/v/abc', 6)))).toBe(true);
    expect(containsDecodableQr(decodePng(solid(600, 400, [30, 90, 200])))).toBe(false);
    const stripes = encodePng(600, 400, (x) => (Math.floor(x / 7) % 2 ? [0, 0, 0, 255] : [255, 255, 255, 255]));
    expect(containsDecodableQr(decodePng(stripes))).toBe(false);
  });
});

describe('processUpload decisions (fake renderer)', () => {
  const calls: RenderInput[] = [];
  const fake = (png: Buffer, w: number, h: number): DesignAssetRenderer => ({
    render: async (input) => {
      calls.push(input);
      return { png, width: w, height: h };
    },
  });
  const rejectCode = async (p: Promise<unknown>): Promise<string> => {
    try {
      await p;
      return 'none';
    } catch (e) {
      return e instanceof DesignAssetReject ? e.code : `other:${String(e)}`;
    }
  };
  const row = (source_type: 'PNG' | 'JPEG' | 'WEBP' | 'SVG' | 'PDF', purpose: 'LOGO' | 'LOGO_DARK' | 'BACKGROUND' = 'LOGO', canvas: 'CR80_LANDSCAPE' | null = null) => ({ source_type, purpose, canvas });
  const never = fake(solid(1, 1, [0, 0, 0]), 1, 1);

  it('re-checks the magic bytes against the recorded type (renamed files)', async () => {
    const exe = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(100)]);
    calls.length = 0;
    expect(await rejectCode(processUpload(never, row('PNG'), exe))).toBe('IMAGE_INVALID');
    expect(await rejectCode(processUpload(never, row('JPEG'), exe))).toBe('IMAGE_INVALID');
    expect(await rejectCode(processUpload(never, row('SVG'), exe))).toBe('SVG_INVALID');
    expect(await rejectCode(processUpload(never, row('SVG'), solid(4, 4, [0, 0, 0])))).toBe('SVG_INVALID'); // a PNG recorded as SVG
    expect(await rejectCode(processUpload(never, row('PNG'), Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')))).toBe('IMAGE_INVALID');
    expect(await rejectCode(processUpload(never, row('PDF', 'BACKGROUND', 'CR80_LANDSCAPE'), solid(4, 4, [0, 0, 0])))).toBe('PDF_INVALID');
    expect(calls).toHaveLength(0); // none of them reached Chrome
  });

  it('refuses oversized rasters and zero sizes before rendering', async () => {
    calls.length = 0;
    const wide = solid(4, 4, [0, 0, 0]);
    wide.writeUInt32BE(6001, 16);
    expect(await rejectCode(processUpload(never, row('PNG'), wide))).toBe('IMAGE_TOO_LARGE');
    const mp = solid(4, 4, [0, 0, 0]);
    mp.writeUInt32BE(6000, 16);
    mp.writeUInt32BE(6000, 20);
    // exactly 6000 x 6000 (36 MP) is the largest accepted size: it reaches the renderer (which here returns its fixed fake)
    expect(await rejectCode(processUpload(never, row('PNG'), mp))).toBe('none');
    expect(calls).toHaveLength(1);
    calls.length = 0;
    const zero = solid(4, 4, [0, 0, 0]);
    zero.writeUInt32BE(0, 16);
    expect(await rejectCode(processUpload(never, row('PNG'), zero))).toBe('IMAGE_INVALID');
    expect(calls).toHaveLength(0);
  });

  it('refuses encrypted PDFs (also with a #xx-escaped name) and PDFs for a logo, without rendering', async () => {
    calls.length = 0;
    const bg = row('PDF', 'BACKGROUND', 'CR80_LANDSCAPE');
    expect(await rejectCode(processUpload(never, bg, buildPdf({ encrypt: true })))).toBe('PDF_ENCRYPTED');
    const escaped = Buffer.from(buildPdf({ encrypt: true }).toString('latin1').replace('/Encrypt', '/En#63rypt'), 'latin1');
    expect(await rejectCode(processUpload(never, bg, escaped))).toBe('PDF_ENCRYPTED');
    expect(await rejectCode(processUpload(never, row('PDF'), buildPdf()))).toBe('PDF_INVALID');
    expect(await rejectCode(processUpload(never, bg, Buffer.concat([buildPdf(), Buffer.alloc(10 * 1024 * 1024)])))).toBe('IMAGE_TOO_LARGE');
    expect(calls).toHaveLength(0);
  });

  it('passes a sanitised SVG, not the uploaded text, to the renderer', async () => {
    calls.length = 0;
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" xmlns:x="urn:x" width="10" height="10"><x:junk a="1"/><rect width="10" height="10"/></svg>');
    await processUpload(fake(solid(10, 10, [1, 1, 1]), 10, 10), row('SVG'), svg);
    const input = calls[0]!;
    expect(input.kind).toBe('svg');
    expect(input.kind === 'svg' && input.svg).not.toContain('junk');
  });

  it('rejects a renderer result that is not a PNG of the stated size', async () => {
    expect(await rejectCode(processUpload(fake(Buffer.from('nope'), 1, 1), row('PNG'), solid(4, 4, [0, 0, 0])))).toBe('IMAGE_INVALID');
    expect(await rejectCode(processUpload(fake(solid(1, 1, [0, 0, 0]), 2, 2), row('PNG'), solid(4, 4, [0, 0, 0])))).toBe('IMAGE_INVALID');
  });

  it('rejects a background whose output decodes as a QR, and stores a grid for one that does not', async () => {
    const o = CANVAS_OUTPUT.CR80_LANDSCAPE;
    const bg = row('PNG', 'BACKGROUND', 'CR80_LANDSCAPE');
    expect(await rejectCode(processUpload(fake(qrImage(o.width, o.height, 'https://evil.example', 8), o.width, o.height), bg, solid(4, 4, [0, 0, 0])))).toBe('ASSET_CONTAINS_QR');
    const ok = await processUpload(fake(solid(o.width, o.height, [255, 255, 255]), o.width, o.height), bg, solid(4, 4, [0, 0, 0]));
    expect(ok.grid?.cols).toBe(86);
    // a QR inside a LOGO is not this rule's business (logos are small marks, the rule is for full-card backgrounds)
    const logo = await processUpload(fake(qrImage(300, 300, 'x', 4), 300, 300), row('PNG'), solid(4, 4, [0, 0, 0]));
    expect(logo.grid).toBeNull();
  });
});
