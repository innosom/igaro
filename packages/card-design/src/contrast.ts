// WCAG 2.x contrast maths (ADR 0052 "Contrast"): relative luminance on 8-bit sRGB, ratio (L1 + 0.05) / (L2 + 0.05),
// compared UNROUNDED. One implementation for the API, the worker and the web editor.

export const HEX_RE = /^#[0-9a-f]{6}$/;

export function parseHex(hex: string): [number, number, number] {
  if (!HEX_RE.test(hex)) throw new TypeError('colour must be lower-case #rrggbb');
  return [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];
}

const channel = (v: number): number => {
  const c = v / 255;
  return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
};

export function luminance(hex: string): number {
  const [r, g, b] = parseHex(hex);
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

export function ratioFromLuminance(a: number, b: number): number {
  const hi = Math.max(a, b);
  const lo = Math.min(a, b);
  return (hi + 0.05) / (lo + 0.05);
}

export function contrastRatio(a: string, b: string): number {
  return ratioFromLuminance(luminance(a), luminance(b));
}

/** Text on a colour fill uses black or white, whichever has the higher ratio (at least 4.58:1 for any colour). */
export function onColour(fill: string): '#000000' | '#ffffff' {
  return contrastRatio('#000000', fill) >= contrastRatio('#ffffff', fill) ? '#000000' : '#ffffff';
}

export const MIN_TEXT_RATIO = 4.5;
export const MIN_NON_TEXT_RATIO = 3;
