// Card primitives (T-039, ADR 0028; layout moved to the published designs in T-077, ADR 0052). No I/O.
// Every dynamic value goes through esc() or a strict validator; images are data: URLs built from sniffed bytes;
// colours are re-emitted only if they are #rrggbb. The document carries a CSP that allows nothing but inline style,
// data: images and data: fonts, and the renderer also aborts every non-data request, so a template bug cannot reach
// the network.
import qrcode from 'qrcode-generator';
import { CANVAS_SIZES_MM, canvasKind, type Canvas } from '@igaro/card-design';

export type CardKind = 'ID_CARD' | 'CERTIFICATE';

export interface CardImage {
  mime: 'image/png' | 'image/jpeg' | 'image/webp';
  bytes: Buffer;
}

/**
 * No script of any kind (the fitter runs through the DevTools protocol, which a CSP does not govern), no network,
 * images and fonts only as data: URLs.
 */
export const CARD_CSP =
  "default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:; script-src 'none'; connect-src 'none'; form-action 'none'; base-uri 'none'";

export const MAX_BLEED_MM = 5;
/** Smallest printed QR (symbol plus its quiet zone) in mm. */
export const MIN_QR_MM = 20;
/** Print resolution of the PNG (ADR 0052 (d) uses 300 dpi for backgrounds). */
export const PNG_DPI = 300;
export const CSS_PX_PER_MM = 96 / 25.4;
/** Device scale factor that makes one CSS px 300/96 output pixels: a CR80 card becomes 1011 x 638 px. */
export const PNG_SCALE = PNG_DPI / 96;
/** Gap between pages in the on-screen document (never printed, never in the PNG clip). */
export const PAGE_GAP_MM = 10;
/** Bleed carried by a CR80 background asset on each side (ADR 0052 (d)). */
export const ASSET_BLEED_MM = 3;

/** Bleed only applies to the ID card canvases; invalid or negative values mean none. */
export function effectiveBleedMm(canvas: Canvas, bleedMm: number | undefined): number {
  if (canvasKind(canvas) !== 'ID_CARD' || bleedMm === undefined || !Number.isFinite(bleedMm) || bleedMm <= 0) return 0;
  return Math.min(bleedMm, MAX_BLEED_MM);
}

export interface PrintSpec {
  /** Trim size in mm. */
  trimWidthMm: number;
  trimHeightMm: number;
  /** Page size in mm: trim plus bleed on every side. */
  widthMm: number;
  heightMm: number;
  bleedMm: number;
}

const round3 = (n: number): number => Math.round(n * 1000) / 1000;

/** The layout is in mm (CSS mm), so the PDF is printed at scale 1: page = trim + bleed. Pure, testable without a browser. */
export function printSpec(canvas: Canvas, bleedMm?: number): PrintSpec {
  const bleed = effectiveBleedMm(canvas, bleedMm);
  const trim = CANVAS_SIZES_MM[canvas];
  return {
    trimWidthMm: trim.width,
    trimHeightMm: trim.height,
    widthMm: round3(trim.width + 2 * bleed),
    heightMm: round3(trim.height + 2 * bleed),
    bleedMm: bleed,
  };
}

// Bidi controls, zero-width and other format characters can reorder or hide text on a card.
// Built from an escaped string so this source file holds no literal line-separator characters.
const UNSAFE_CHARS = new RegExp(
  // eslint-disable-next-line no-control-regex
  '[\\u0000-\\u0008\\u000b-\\u001f\\u007f-\\u009f\\u00ad\\u061c\\u180e\\u200b-\\u200f\\u2028-\\u202e\\u2060-\\u206f\\ufeff\\ufff9-\\ufffb]',
  'g',
);

export function esc(value: string): string {
  return value
    .replace(UNSAFE_CHARS, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/`/g, '&#96;');
}

export function safeColor(value: string | null | undefined, fallback: string): string {
  if (typeof value === 'string') {
    const m = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.exec(value.trim());
    if (m) {
      const h = m[1]!;
      return `#${(h.length === 3 ? [...h].map((c) => c + c).join('') : h).toLowerCase()}`;
    }
  }
  return fallback;
}

/** Black or white text for a background, by WCAG relative luminance. */
export function contrastText(hex: string): '#000000' | '#ffffff' {
  const lin = (v: number): number => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  const l = 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
  return l > 0.179 ? '#000000' : '#ffffff';
}

/** Identify an image by magic bytes (never by a stored name or type). */
export function sniffImage(bytes: Buffer): CardImage['mime'] | null {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 12 && bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

export function dataUrl(img: CardImage): string {
  return `data:${img.mime};base64,${img.bytes.toString('base64')}`;
}

const TOKEN_PATH = /^\/v\/[A-Za-z0-9_-]{16,128}$/;

/** The QR payload must be exactly an https (or http, dev) /v/<token> URL: no query, no fragment, no credentials. */
export function assertVerifyUrl(url: string): void {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new Error('invalid verify URL');
  }
  if ((u.protocol !== 'https:' && u.protocol !== 'http:') || u.username || u.password || u.search || u.hash || !TOKEN_PATH.test(u.pathname)) {
    throw new Error('invalid verify URL');
  }
}

const HEX6 = /^#[0-9a-f]{6}$/;

/**
 * QR as inline SVG: modules in `color` (default black) on an opaque white tile that includes the 4-module quiet zone.
 * The only input that reaches the symbol is the verify URL; the colour is validated and is never data.
 */
export function qrSvg(verifyUrl: string, color = '#000000'): string {
  assertVerifyUrl(verifyUrl);
  if (!HEX6.test(color)) throw new Error('invalid QR colour');
  const qr = qrcode(0, 'M');
  qr.addData(verifyUrl, 'Byte');
  qr.make();
  const n = qr.getModuleCount();
  const q = 4;
  let d = '';
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (qr.isDark(r, c)) d += `M${c + q} ${r + q}h1v1h-1z`;
    }
  }
  const size = n + q * 2;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges" role="img" aria-label="QR code"><rect width="${size}" height="${size}" fill="#ffffff"/><path d="${d}" fill="${color}"/></svg>`;
}

/** The module matrix, for tests that need to decode what the QR holds. */
export function qrMatrix(verifyUrl: string): boolean[][] {
  assertVerifyUrl(verifyUrl);
  const qr = qrcode(0, 'M');
  qr.addData(verifyUrl, 'Byte');
  qr.make();
  const n = qr.getModuleCount();
  return Array.from({ length: n }, (_, r) => Array.from({ length: n }, (_, c) => qr.isDark(r, c)));
}
