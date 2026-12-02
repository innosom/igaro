// Test helper (T-077): decode the QR code of a rendered card with jsQR (already a dependency for the background QR rule
// of design.asset.process, T-076), so no new package is needed. Returns the text of the first code found, or null.
// Tries the full image, then box-downscaled copies (a 300 dpi A4 page has a small QR relative to its size).
import { decodePng, decodeQrText, downscale, type Rgba } from './design-asset-image.js';

export function decodeQrFromRgba(img: Rgba): string | null {
  for (const f of [1, 2, 3]) {
    const text = decodeQrText(f === 1 ? img : downscale(img, f));
    if (text !== null) return text;
  }
  return null;
}

export function decodeQrFromPng(png: Buffer): string | null {
  return decodeQrFromRgba(decodePng(png));
}
