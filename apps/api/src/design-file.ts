// Magic-byte detection and header-only size checks for design uploads (T-075, ADR 0052 (d), stage 1). The file name and
// the client's content type are never used. Nothing is decoded here: pixels are only ever processed by the worker's
// locked-down browser (T-076). Dimensions come from the header so an oversized image is refused before any decoding.
export type DesignFileType = 'PNG' | 'JPEG' | 'WEBP' | 'SVG' | 'PDF';

export const MAX_SIDE_PX = 6000;
export const MAX_PIXELS = 36_000_000;
export const MAX_SVG_BYTES = 1024 * 1024;

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Type from the leading bytes, or null when it is none of the accepted types. */
export function sniffDesignFile(b: Buffer): DesignFileType | null {
  if (b.length >= 8 && b.subarray(0, 8).equals(PNG_SIG)) return 'PNG';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'JPEG';
  if (b.length >= 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'WEBP';
  if (b.length >= 5 && b.toString('latin1', 0, 5) === '%PDF-') return 'PDF';
  if (looksLikeSvg(b)) return 'SVG';
  return null;
}

function decodeUtf8(b: Buffer): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(b);
  } catch {
    return null;
  }
}

/** Valid UTF-8; after an optional BOM and whitespace `<?xml` or `<svg`. (Full structure checks are the worker's.) */
function looksLikeSvg(b: Buffer): boolean {
  const start = b.length >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf ? 3 : 0; // optional UTF-8 BOM
  const lead = b.subarray(start, start + 1024).toString('utf8').trimStart();
  return lead.startsWith('<?xml') || lead.startsWith('<svg');
}

/** Whole-file SVG sanity: valid UTF-8 with an svg root element in the SVG namespace. Returns false = damaged. */
export function svgIsPlausible(b: Buffer): boolean {
  const s = decodeUtf8(b);
  if (s === null) return false;
  return /<svg[\s>]/.test(s) && /xmlns\s*=\s*["']http:\/\/www\.w3\.org\/2000\/svg["']/.test(s);
}

export interface Size {
  width: number;
  height: number;
}

/** Raster width and height from the file header. null = the header is missing or damaged. */
export function rasterSize(b: Buffer, type: 'PNG' | 'JPEG' | 'WEBP'): Size | null {
  if (type === 'PNG') {
    if (b.length < 24 || b.toString('latin1', 12, 16) !== 'IHDR') return null;
    return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  }
  if (type === 'WEBP') return webpSize(b);
  return jpegSize(b);
}

function jpegSize(b: Buffer): Size | null {
  let i = 2;
  while (i + 4 <= b.length) {
    if (b[i] !== 0xff) return null;
    let m = b[i + 1]!;
    while (m === 0xff && i + 2 < b.length) {
      i += 1; // fill bytes
      m = b[i + 1]!;
    }
    if (i + 4 > b.length) return null;
    if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) {
      i += 2; // markers without a length
      continue;
    }
    if (m === 0xd9 || m === 0xda) return null; // end of image / start of scan before any frame header
    const len = b.readUInt16BE(i + 2);
    if (len < 2) return null;
    const sof = m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc;
    if (sof) {
      if (i + 9 > b.length) return null;
      return { height: b.readUInt16BE(i + 5), width: b.readUInt16BE(i + 7) };
    }
    i += 2 + len;
  }
  return null;
}

function webpSize(b: Buffer): Size | null {
  if (b.length < 30) return null;
  const chunk = b.toString('latin1', 12, 16);
  if (chunk === 'VP8 ') {
    if (b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) return null;
    return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
  }
  if (chunk === 'VP8L') {
    if (b[20] !== 0x2f) return null;
    const bits = b.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  if (chunk === 'VP8X') {
    return { width: (b[24]! | (b[25]! << 8) | (b[26]! << 16)) + 1, height: (b[27]! | (b[28]! << 8) | (b[29]! << 16)) + 1 };
  }
  return null;
}

export const sizeIsAllowed = (s: Size): boolean =>
  s.width >= 1 && s.height >= 1 && s.width <= MAX_SIDE_PX && s.height <= MAX_SIDE_PX && s.width * s.height <= MAX_PIXELS;
export const sizeIsValid = (s: Size): boolean => s.width >= 1 && s.height >= 1;
