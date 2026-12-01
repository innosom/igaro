// Bundled open-licence fonts (ADR 0052 "Fonts"). Adding a font is a migration (CHECK list) plus files.
export const FONT_IDS = [
  'montserrat',
  'inter',
  'roboto',
  'lato',
  'open-sans',
  'poppins',
  'noto-sans',
  'merriweather',
  'playfair-display',
  'amiri',
] as const;
export type FontId = (typeof FONT_IDS)[number];
export const DEFAULT_FONT: FontId = 'noto-sans';

export const isFontId = (v: unknown): v is FontId => typeof v === 'string' && (FONT_IDS as readonly string[]).includes(v);

/** Fallback chain everywhere: the chosen font, then noto-sans, then amiri (so Arabic names render). */
export const fontChain = (id: FontId): FontId[] => [...new Set<FontId>([id, 'noto-sans', 'amiri'])];
