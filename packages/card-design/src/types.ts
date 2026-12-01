// Template format `igaro.card-design.v1` (ADR 0052 (b)). Pure data: no expressions, HTML, CSS, URLs or scripts.
import type { FontId } from './fonts.js';

export const SCHEMA_ID = 'igaro.card-design.v1' as const;

export const CANVAS_SIZES_MM = {
  CR80_LANDSCAPE: { width: 85.6, height: 54 },
  CR80_PORTRAIT: { width: 54, height: 85.6 },
  A4_LANDSCAPE: { width: 297, height: 210 },
  A4_PORTRAIT: { width: 210, height: 297 },
} as const;
export type Canvas = keyof typeof CANVAS_SIZES_MM;
export const CANVASES = Object.keys(CANVAS_SIZES_MM) as Canvas[];

export const KINDS = ['ID_CARD', 'CERTIFICATE'] as const;
export type Kind = (typeof KINDS)[number];

export const canvasKind = (c: Canvas): Kind => (c.startsWith('CR80') ? 'ID_CARD' : 'CERTIFICATE');

/** A `#rrggbb` colour or a theme reference. `theme.onX` is the black/white "on-colour" of that theme colour (ADR 0052 addition). */
export type ThemeRef =
  | 'theme.primary'
  | 'theme.secondary'
  | 'theme.accent'
  | 'theme.text'
  | 'theme.background'
  | 'theme.onPrimary'
  | 'theme.onSecondary'
  | 'theme.onAccent';
export const THEME_REFS: readonly ThemeRef[] = [
  'theme.primary',
  'theme.secondary',
  'theme.accent',
  'theme.text',
  'theme.background',
  'theme.onPrimary',
  'theme.onSecondary',
  'theme.onAccent',
];
export type Colour = string; // `#rrggbb` lower-case or ThemeRef

export interface Theme {
  primaryColor: string;
  secondaryColor: string;
  accentColor: string;
  textColor: string;
  backgroundColor: string;
}

export const ELEMENT_TYPES = [
  'logo',
  'institutionName',
  'cardTitle',
  'typeName',
  'holderName',
  'idNumber',
  'credentialNumber',
  'attribute',
  'attributeList',
  'issuedAt',
  'expiresAt',
  'signedBy',
  'verifyNotice',
  'text',
  'photo',
  'qr',
  'rect',
  'line',
] as const;
export type ElementType = (typeof ELEMENT_TYPES)[number];

export const DATE_FORMATS = ['YYYY-MM-DD', 'DD/MM/YYYY', 'D MMMM YYYY'] as const;
export type DateFormat = (typeof DATE_FORMATS)[number];

export interface TextProps {
  font: FontId | 'heading' | 'body';
  size: number;
  weight: 400 | 700;
  color: Colour;
  align: 'left' | 'center' | 'right';
  verticalAlign: 'top' | 'middle' | 'bottom';
  uppercase: boolean;
  fill: Colour | null;
  maxLines: number;
}

interface Box {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
  hidden?: boolean;
}

export type Element = Box &
  (
    | { type: 'logo'; variant: 'default' | 'dark' }
    | ({ type: 'institutionName' | 'cardTitle' | 'typeName' | 'holderName' | 'signedBy' | 'verifyNotice' } & TextProps)
    | ({ type: 'idNumber' | 'credentialNumber'; label: string | null } & TextProps)
    | ({ type: 'attribute'; key: string; showLabel: boolean } & TextProps)
    | ({ type: 'attributeList'; exclude: string[]; max: number } & TextProps)
    | ({ type: 'issuedAt' | 'expiresAt'; label: string | null; dateFormat: DateFormat } & TextProps)
    | ({ type: 'text'; content: string } & TextProps)
    | { type: 'photo'; frame: 'rect' | 'rounded' | 'circle'; borderColor: Colour | null }
    | { type: 'qr'; color: Colour }
    | { type: 'rect'; fill: Colour | null; stroke: Colour | null; strokeWidth: number; radius: number }
    | { type: 'line'; orientation: 'horizontal' | 'vertical'; color: Colour }
  );

export interface Side {
  backgroundColor: Colour;
  backgroundAssetId: string | null;
  elements: Element[];
}

export interface Template {
  schema: typeof SCHEMA_ID;
  canvas: Canvas;
  front: Side;
  back: Side | null;
}

/** One finding. `path` is a JSON path into the template, `elementId` is set when it belongs to one element. */
export interface Issue {
  path: string;
  code: string;
  elementId?: string;
}

/** Facts about an asset the validator needs (the API loads them under RLS; the package does no I/O). */
export interface AssetInfo {
  purpose: 'LOGO' | 'LOGO_DARK' | 'BACKGROUND';
  canvas: Canvas | null;
  status: 'PROCESSING' | 'READY' | 'REJECTED';
  luminanceGrid: LuminanceGrid | null;
}

/**
 * Luminance grid stored by the asset worker (T-076) for backgrounds: cells cover the TRIM box (no bleed), row-major,
 * `cellMm` 1 for CR80 and 2 for A4; `min`/`max` are relative luminance of each cell as integers 0..10000.
 */
export interface LuminanceGrid {
  cellMm: number;
  cols: number;
  rows: number;
  min: number[];
  max: number[];
}
