// Byte-level helpers for design.asset.process (T-076, ADR 0052 (d)): magic-byte detection, raster headers, animation
// removal, a minimal decoder for the PNG that Chrome writes, the luminance grid, and QR detection on that PNG.
// Nothing here trusts the file name or a client content type; nothing here parses the uploaded file beyond headers.
import { inflateSync } from 'node:zlib';
import * as jsqrModule from 'jsqr';

type JsQr = (data: Uint8ClampedArray, width: number, height: number, opts?: { inversionAttempts?: 'dontInvert' | 'onlyInvert' | 'attemptBoth' | 'invertFirst' }) => unknown;
/** jsQR is a UMD bundle: depending on the loader the function is the module, its default, or default.default. */
const jsQR: JsQr = ((): JsQr => {
  let m: unknown = jsqrModule;
  for (let i = 0; i < 3 && typeof m !== 'function'; i++) m = (m as { default?: unknown } | null)?.default;
  if (typeof m !== 'function') throw new Error('jsqr not loadable');
  return m as JsQr;
})();

export type SourceType = 'PNG' | 'JPEG' | 'WEBP' | 'SVG' | 'PDF';
export type RasterType = 'PNG' | 'JPEG' | 'WEBP';

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Magic-byte detection, the same rules as the API's upload check (ADR 0052 (d) table). null = unsupported. */
export function detectSourceType(b: Buffer): SourceType | null {
  if (b.length >= 8 && b.subarray(0, 8).equals(PNG_SIG)) return 'PNG';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'JPEG';
  if (b.length >= 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'WEBP';
  if (b.length >= 5 && b.toString('latin1', 0, 5) === '%PDF-') return 'PDF';
  if (looksLikeSvg(b)) return 'SVG';
  return null;
}

function looksLikeSvg(b: Buffer): boolean {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(b.subarray(0, Math.min(b.length, 4096 * 4)));
  } catch {
    // The 16 KiB cut may split a multi-byte character: only a decode error before the cut counts.
    if (b.length <= 4096 * 4) return false;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(b.subarray(0, Math.min(b.length, 4096 * 4 - 4)));
    } catch {
      return false;
    }
  }
  const t = text.replace(/^\uFEFF/, '').trimStart();
  return t.startsWith('<?xml') || t.startsWith('<svg');
}

export interface Dimensions {
  width: number;
  height: number;
}

const be24 = (b: Buffer, o: number): number => b[o]! | (b[o + 1]! << 8) | (b[o + 2]! << 16);

/** Header dimensions (the encoded size, before any EXIF rotation). null when the header is not a valid one of its type. */
export function rasterHeader(b: Buffer, type: RasterType): Dimensions | null {
  try {
    if (type === 'PNG') {
      if (b.length < 33 || b.toString('latin1', 12, 16) !== 'IHDR') return null;
      return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
    }
    if (type === 'JPEG') {
      let o = 2;
      while (o + 4 <= b.length) {
        if (b[o] !== 0xff) return null;
        let m = b[o + 1]!;
        while (m === 0xff && o + 2 < b.length) {
          o += 1;
          m = b[o + 1]!;
        }
        if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) {
          o += 2;
          continue;
        }
        const len = b.readUInt16BE(o + 2);
        if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
          if (o + 9 > b.length) return null;
          return { height: b.readUInt16BE(o + 5), width: b.readUInt16BE(o + 7) };
        }
        if (m === 0xda || m === 0xd9) return null; // scan or EOI before any frame header
        o += 2 + len;
      }
      return null;
    }
    // WebP
    const kind = b.toString('latin1', 12, 16);
    if (kind === 'VP8X') return { width: be24(b, 24) + 1, height: be24(b, 27) + 1 };
    if (kind === 'VP8L') {
      if (b[20] !== 0x2f) return null;
      const v = b.readUInt32LE(21);
      return { width: (v & 0x3fff) + 1, height: ((v >>> 14) & 0x3fff) + 1 };
    }
    if (kind === 'VP8 ') {
      if (b.length < 30 || b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) return null;
      return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
    }
    return null;
  } catch {
    return null;
  }
}

/** Animated images keep the first frame (ADR 0052). APNG: drop acTL/fcTL/fdAT. WebP: rebuild a still from frame 1. */
export function firstFrameOnly(b: Buffer, type: RasterType): Buffer {
  if (type === 'PNG') return stripApng(b);
  if (type === 'WEBP') return stillWebp(b);
  return b;
}

function stripApng(b: Buffer): Buffer {
  const parts: Buffer[] = [b.subarray(0, 8)];
  let o = 8;
  while (o + 12 <= b.length) {
    const len = b.readUInt32BE(o);
    const end = o + 12 + len;
    if (end > b.length) break;
    const type = b.toString('latin1', o + 4, o + 8);
    if (type !== 'acTL' && type !== 'fcTL' && type !== 'fdAT') parts.push(b.subarray(o, end));
    o = end;
    if (type === 'IEND') break;
  }
  return Buffer.concat(parts);
}

function stillWebp(b: Buffer): Buffer {
  if (b.toString('latin1', 12, 16) !== 'VP8X' || !(b[20]! & 0x02)) return b; // not animated
  let o = 12;
  while (o + 8 <= b.length) {
    const type = b.toString('latin1', o, o + 4);
    const len = b.readUInt32LE(o + 4);
    if (type === 'ANMF' && o + 8 + len <= b.length && len > 16) {
      const w = be24(b, o + 8 + 6) + 1;
      const h = be24(b, o + 8 + 9) + 1;
      const frame = b.subarray(o + 8 + 16, o + 8 + len);
      const hasAlpha = frame.toString('latin1', 0, 4) === 'ALPH' || frame.includes('VP8L');
      const vp8x = Buffer.alloc(18);
      vp8x.write('VP8X', 0, 'latin1');
      vp8x.writeUInt32LE(10, 4);
      vp8x[8] = hasAlpha ? 0x10 : 0;
      vp8x.writeUIntLE(w - 1, 12, 3);
      vp8x.writeUIntLE(h - 1, 15, 3);
      const body = Buffer.concat([Buffer.from('WEBP', 'latin1'), vp8x, frame]);
      const head = Buffer.alloc(8);
      head.write('RIFF', 0, 'latin1');
      head.writeUInt32LE(body.length, 4);
      return Buffer.concat([head, body]);
    }
    o += 8 + len + (len & 1);
  }
  return b; // no frame found: Chrome decides (and the result is still re-encoded)
}

export interface Rgba {
  width: number;
  height: number;
  data: Uint8Array;
}

/** Decode the PNG Chrome produced (8-bit grey, grey+alpha, RGB or RGBA, not interlaced). Throws on anything else. */
export function decodePng(b: Buffer): Rgba {
  if (b.length < 33 || !b.subarray(0, 8).equals(PNG_SIG)) throw new Error('not a png');
  const width = b.readUInt32BE(16);
  const height = b.readUInt32BE(20);
  const depth = b[24];
  const ctype = b[25]!;
  if (depth !== 8 || b[28] !== 0 || ![0, 2, 4, 6].includes(ctype) || width < 1 || height < 1 || width * height > 40_000_000) {
    throw new Error('unsupported png');
  }
  const idat: Buffer[] = [];
  for (let o = 8; o + 12 <= b.length; ) {
    const len = b.readUInt32BE(o);
    const type = b.toString('latin1', o + 4, o + 8);
    if (type === 'IDAT') idat.push(b.subarray(o + 8, o + 8 + len));
    if (type === 'IEND') break;
    o += 12 + len;
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ctype as 0 | 2 | 4 | 6];
  const stride = width * bpp;
  const raw = inflateSync(Buffer.concat(idat));
  if (raw.length < (stride + 1) * height) throw new Error('short png');
  const out = new Uint8Array(width * height * 4);
  let prev = new Uint8Array(stride);
  let cur = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)]!;
    const src = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? cur[x - bpp]! : 0;
      const up = prev[x]!;
      const c = x >= bpp ? prev[x - bpp]! : 0;
      let v = src[x]!;
      if (f === 1) v += a;
      else if (f === 2) v += up;
      else if (f === 3) v += (a + up) >> 1;
      else if (f === 4) {
        const p = a + up - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? up : c;
      } else if (f !== 0) throw new Error('bad filter');
      cur[x] = v & 0xff;
    }
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      if (ctype === 6) {
        out[o] = cur[x * 4]!; out[o + 1] = cur[x * 4 + 1]!; out[o + 2] = cur[x * 4 + 2]!; out[o + 3] = cur[x * 4 + 3]!;
      } else if (ctype === 2) {
        out[o] = cur[x * 3]!; out[o + 1] = cur[x * 3 + 1]!; out[o + 2] = cur[x * 3 + 2]!; out[o + 3] = 255;
      } else {
        const g = cur[x * bpp]!;
        out[o] = g; out[o + 1] = g; out[o + 2] = g; out[o + 3] = ctype === 4 ? cur[x * 2 + 1]! : 255;
      }
    }
    [prev, cur] = [cur, prev];
  }
  return { width, height, data: out };
}

export interface LuminanceGrid {
  cellMm: number;
  cols: number;
  rows: number;
  min: number[];
  max: number[];
}

const CHANNEL = ((): Float64Array => {
  const t = new Float64Array(256);
  for (let i = 0; i < 256; i++) {
    const c = i / 255;
    t[i] = c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  }
  return t;
})();

/**
 * Per-cell minimum and maximum relative luminance (WCAG, 8-bit sRGB, same formula as @igaro/card-design `luminance`) as
 * integers 0..10000, row-major over the TRIM box. The image is the canvas at 300 dpi including bleed; `bleedMm` on each side.
 * Cells are `cellMm` square; the last column and row may be partial.
 */
export function luminanceGrid(img: Rgba, trimWmm: number, trimHmm: number, bleedMm: number, cellMm: number): LuminanceGrid {
  const pxPerMm = 300 / 25.4;
  const cols = Math.ceil(trimWmm / cellMm - 1e-9);
  const rows = Math.ceil(trimHmm / cellMm - 1e-9);
  const min = new Array<number>(cols * rows).fill(10000);
  const max = new Array<number>(cols * rows).fill(0);
  const ox = bleedMm * pxPerMm;
  const oy = bleedMm * pxPerMm;
  const x0s: number[] = [];
  for (let c = 0; c < cols; c++) x0s.push(Math.round(ox + c * cellMm * pxPerMm));
  x0s.push(Math.min(img.width, Math.round(ox + trimWmm * pxPerMm)));
  const y0s: number[] = [];
  for (let r = 0; r < rows; r++) y0s.push(Math.round(oy + r * cellMm * pxPerMm));
  y0s.push(Math.min(img.height, Math.round(oy + trimHmm * pxPerMm)));
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      let lo = 10000;
      let hi = 0;
      const xe = Math.max(x0s[c]! + 1, x0s[c + 1]!);
      const ye = Math.max(y0s[r]! + 1, y0s[r + 1]!);
      for (let y = y0s[r]!; y < ye && y < img.height; y++) {
        for (let x = x0s[c]!; x < xe && x < img.width; x++) {
          const o = (y * img.width + x) * 4;
          const l = Math.round(10000 * (0.2126 * CHANNEL[img.data[o]!]! + 0.7152 * CHANNEL[img.data[o + 1]!]! + 0.0722 * CHANNEL[img.data[o + 2]!]!));
          if (l < lo) lo = l;
          if (l > hi) hi = l;
        }
      }
      min[r * cols + c] = lo;
      max[r * cols + c] = hi;
    }
  }
  return { cellMm, cols, rows, min, max };
}

/** Box-average downscale by an integer factor (helps jsQR find large, soft-edged codes). */
export function downscale(img: Rgba, f: number): Rgba {
  const w = Math.floor(img.width / f);
  const h = Math.floor(img.height / f);
  const data = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const acc = [0, 0, 0, 0];
      for (let dy = 0; dy < f; dy++) {
        for (let dx = 0; dx < f; dx++) {
          const o = ((y * f + dy) * img.width + (x * f + dx)) * 4;
          acc[0]! += img.data[o]!; acc[1]! += img.data[o + 1]!; acc[2]! += img.data[o + 2]!; acc[3]! += img.data[o + 3]!;
        }
      }
      const o = (y * w + x) * 4;
      data[o] = acc[0]! / (f * f); data[o + 1] = acc[1]! / (f * f); data[o + 2] = acc[2]! / (f * f); data[o + 3] = 255;
    }
  }
  return { width: w, height: h, data };
}

/** The text of the first QR code jsQR finds in the image as it is (no inversion), or null. Used by tests (T-077). */
export function decodeQrText(img: Rgba): string | null {
  const r = jsQR(new Uint8ClampedArray(img.data.buffer, img.data.byteOffset, img.data.byteLength), img.width, img.height, { inversionAttempts: 'dontInvert' }) as { data?: unknown } | null;
  return r && typeof r.data === 'string' ? r.data : null;
}

/** True when a QR code can be decoded anywhere in the image (full size, then 2x and 4x smaller). */
export function containsDecodableQr(img: Rgba): boolean {
  const attempt = (i: Rgba): boolean =>
    jsQR(new Uint8ClampedArray(i.data.buffer, i.data.byteOffset, i.data.byteLength), i.width, i.height, { inversionAttempts: 'attemptBoth' }) !== null;
  if (attempt(img)) return true;
  for (const f of [2, 4]) {
    if (img.width / f >= 40 && img.height / f >= 40 && attempt(downscale(img, f))) return true;
  }
  return false;
}
