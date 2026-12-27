// The six built-in layouts (ADR 0052 (b)). Templates in the package, theme references only. A test proves each one
// passes save validation and the publish rules with the default theme and with extreme themes.
import { CANVAS_SIZES_MM, type Canvas, type Element, type Kind, type Side, type Template, type TextProps } from './types.js';

export type BuiltInId = 'id-classic' | 'id-band' | 'id-portrait' | 'cert-classic' | 'cert-modern' | 'cert-portrait';

export interface BuiltIn {
  id: BuiltInId;
  kind: Kind;
  canvas: Canvas;
  name: string;
  template: Template;
}

type Box = { x: number; y: number; width: number; height: number };
const b = (x: number, y: number, width: number, height: number): Box => ({ x, y, width, height });

const textProps = (size: number, o: Partial<TextProps> = {}): TextProps => ({
  font: 'body',
  size,
  weight: 400,
  color: 'theme.text',
  align: 'left',
  verticalAlign: 'middle',
  uppercase: false,
  fill: null,
  maxLines: 1,
  ...o,
});

const heading = (size: number, o: Partial<TextProps> = {}): TextProps => textProps(size, { font: 'heading', weight: 700, ...o });

const logo = (id: string, bx: Box): Element => ({ id, type: 'logo', ...bx, variant: 'default' });
const rect = (id: string, bx: Box, fill: string): Element => ({
  id,
  type: 'rect',
  ...bx,
  fill,
  stroke: null,
  strokeWidth: 0.1,
  radius: 0,
});
const qr = (bx: Box): Element => ({ id: 'qr', type: 'qr', ...bx, color: '#000000' });
const photo = (bx: Box): Element => ({ id: 'photo', type: 'photo', ...bx, frame: 'rounded', borderColor: null });

const side = (elements: Element[]): Side => ({ backgroundColor: 'theme.background', backgroundAssetId: null, elements });

const tpl = (canvas: Canvas, elements: Element[]): Template => ({
  schema: 'igaro.card-design.v1',
  canvas,
  front: side(elements),
  back: null,
});

// Element factories with fixed ids so a layout reads like a table.
const el = {
  institutionName: (bx: Box, p: TextProps): Element => ({ id: 'institution-name', type: 'institutionName', ...bx, ...p }),
  cardTitle: (bx: Box, p: TextProps): Element => ({ id: 'card-title', type: 'cardTitle', ...bx, ...p }),
  typeName: (bx: Box, p: TextProps): Element => ({ id: 'type-name', type: 'typeName', ...bx, ...p }),
  holderName: (bx: Box, p: TextProps): Element => ({ id: 'holder-name', type: 'holderName', ...bx, ...p }),
  idNumber: (bx: Box, p: TextProps, l: string | null): Element => ({ id: 'id-number', type: 'idNumber', ...bx, ...p, label: l }),
  credentialNumber: (bx: Box, p: TextProps, l: string | null): Element => ({
    id: 'credential-number',
    type: 'credentialNumber',
    ...bx,
    ...p,
    label: l,
  }),
  issuedAt: (bx: Box, p: TextProps, l: string | null): Element => ({
    id: 'issued-at',
    type: 'issuedAt',
    ...bx,
    ...p,
    label: l,
    dateFormat: 'YYYY-MM-DD',
  }),
  expiresAt: (bx: Box, p: TextProps, l: string | null): Element => ({
    id: 'expires-at',
    type: 'expiresAt',
    ...bx,
    ...p,
    label: l,
    dateFormat: 'YYYY-MM-DD',
  }),
  signedBy: (bx: Box, p: TextProps): Element => ({ id: 'signed-by', type: 'signedBy', ...bx, ...p }),
  verifyNotice: (bx: Box, p: TextProps): Element => ({ id: 'verify-notice', type: 'verifyNotice', ...bx, ...p }),
  text: (id: string, bx: Box, p: TextProps, content: string): Element => ({ id, type: 'text', ...bx, ...p, content }),
  attributeList: (bx: Box, p: TextProps): Element => ({ id: 'attributes', type: 'attributeList', ...bx, ...p, exclude: [], max: 8 }),
};

const ON_PRIMARY = { color: 'theme.onPrimary' } as const;

const idClassic = tpl('CR80_LANDSCAPE', [
  rect('header', b(0, 0, 85.6, 12), 'theme.primary'),
  logo('logo', b(3, 1.5, 14, 9)),
  el.institutionName(b(19, 1.5, 63, 5), heading(9, ON_PRIMARY)),
  el.cardTitle(b(19, 6.5, 63, 4), textProps(6.5, ON_PRIMARY)),
  photo(b(4, 16, 20, 25)),
  el.holderName(b(28, 16, 34, 9), heading(11, { maxLines: 3 })),
  el.typeName(b(28, 25, 34, 5), textProps(8)),
  el.idNumber(b(28, 31, 34, 4), textProps(7), 'ID'),
  el.credentialNumber(b(28, 36, 34, 4), textProps(7), 'No.'),
  el.expiresAt(b(28, 41, 34, 4), textProps(7), 'Expires'),
  el.verifyNotice(b(4, 46.5, 56, 3.5), textProps(6)),
  el.signedBy(b(4, 50, 56, 3), textProps(5)),
  qr(b(63.6, 31, 20, 20)),
]);

const idBand = tpl('CR80_LANDSCAPE', [
  rect('band', b(0, 0, 16, 54), 'theme.primary'),
  logo('logo', b(2, 3, 12, 12)),
  el.institutionName(b(20, 3, 62, 5), heading(9)),
  el.cardTitle(b(20, 8.5, 62, 4), textProps(7)),
  photo(b(20, 16, 18, 22.5)),
  el.holderName(b(42, 16, 40, 9), heading(11, { maxLines: 3 })),
  el.typeName(b(42, 25, 40, 5), textProps(8)),
  el.idNumber(b(42, 31, 20, 4), textProps(7), 'ID'),
  el.credentialNumber(b(42, 36, 20, 4), textProps(7), 'No.'),
  el.expiresAt(b(42, 41, 20, 4), textProps(7), 'Expires'),
  el.verifyNotice(b(20, 46.5, 40, 3.5), textProps(6)),
  el.signedBy(b(20, 50, 40, 3), textProps(5)),
  qr(b(63.6, 31, 20, 20)),
]);

const idPortrait = tpl('CR80_PORTRAIT', [
  rect('header', b(0, 0, 54, 14), 'theme.primary'),
  logo('logo', b(3, 2, 10, 10)),
  el.institutionName(b(15, 2, 37, 5), heading(8, ON_PRIMARY)),
  el.cardTitle(b(15, 7.5, 37, 4), textProps(6, ON_PRIMARY)),
  photo(b(18, 15, 18, 22.5)),
  el.holderName(b(3, 39, 48, 7), heading(11, { align: 'center' })),
  el.typeName(b(3, 46, 48, 4), textProps(8, { align: 'center' })),
  el.idNumber(b(3, 50, 48, 3.5), textProps(7, { align: 'center' }), 'ID'),
  el.credentialNumber(b(3, 53.5, 48, 3.5), textProps(7, { align: 'center' }), 'No.'),
  el.expiresAt(b(3, 57, 48, 3.5), textProps(7, { align: 'center' }), 'Expires'),
  qr(b(17, 61.5, 20, 20)),
  el.verifyNotice(b(3, 81.5, 48, 3.5), textProps(6, { align: 'center' })),
]);

const certClassic = tpl('A4_LANDSCAPE', [
  rect('header', b(0, 0, 297, 30), 'theme.primary'),
  logo('logo', b(12, 5, 35, 20)),
  el.institutionName(b(55, 6, 230, 10), heading(22, { ...ON_PRIMARY, align: 'center' })),
  el.cardTitle(b(55, 17, 230, 8), textProps(14, { ...ON_PRIMARY, align: 'center' })),
  el.typeName(b(20, 45, 257, 14), heading(28, { align: 'center' })),
  el.text('certifies', b(20, 65, 257, 8), textProps(14, { align: 'center' }), 'This certifies that'),
  el.holderName(b(20, 76, 257, 18), heading(36, { align: 'center' })),
  el.attributeList(b(40, 100, 217, 40), textProps(12, { align: 'center', maxLines: 5 })),
  el.issuedAt(b(20, 150, 100, 8), textProps(12), 'Issued'),
  el.expiresAt(b(20, 160, 100, 8), textProps(12), 'Expires'),
  el.credentialNumber(b(20, 170, 120, 8), textProps(11), 'Certificate no.'),
  el.signedBy(b(20, 183, 150, 6), textProps(10)),
  el.verifyNotice(b(20, 193, 150, 6), textProps(8)),
  qr(b(255, 165, 30, 30)),
]);

const certModern = tpl('A4_LANDSCAPE', [
  rect('band', b(0, 0, 40, 210), 'theme.primary'),
  logo('logo', b(6, 10, 28, 28)),
  el.cardTitle(b(6, 45, 28, 30), textProps(11, { ...ON_PRIMARY, align: 'center', verticalAlign: 'top', maxLines: 5 })),
  el.institutionName(b(50, 10, 230, 8), heading(14)),
  el.typeName(b(50, 25, 230, 14), heading(26)),
  el.text('certifies', b(50, 55, 230, 8), textProps(14), 'This certifies that'),
  el.holderName(b(50, 66, 230, 18), heading(34)),
  el.attributeList(b(50, 92, 230, 45), textProps(12, { maxLines: 5 })),
  el.issuedAt(b(50, 150, 100, 8), textProps(12), 'Issued'),
  el.expiresAt(b(50, 160, 100, 8), textProps(12), 'Expires'),
  el.credentialNumber(b(50, 170, 140, 8), textProps(11), 'Certificate no.'),
  el.signedBy(b(50, 184, 150, 6), textProps(10)),
  el.verifyNotice(b(50, 193, 150, 6), textProps(8)),
  qr(b(247, 160, 30, 30)),
]);

const certPortrait = tpl('A4_PORTRAIT', [
  rect('header', b(0, 0, 210, 40), 'theme.primary'),
  logo('logo', b(10, 6, 38, 28)),
  el.institutionName(b(55, 8, 145, 12), heading(20, ON_PRIMARY)),
  el.cardTitle(b(55, 22, 145, 10), textProps(13, ON_PRIMARY)),
  el.typeName(b(15, 60, 180, 16), heading(26, { align: 'center' })),
  el.text('certifies', b(15, 85, 180, 8), textProps(14, { align: 'center' }), 'This certifies that'),
  el.holderName(b(15, 96, 180, 18), heading(32, { align: 'center' })),
  el.attributeList(b(25, 125, 160, 60), textProps(12, { align: 'center', maxLines: 5 })),
  el.issuedAt(b(15, 200, 90, 8), textProps(12), 'Issued'),
  el.expiresAt(b(15, 210, 90, 8), textProps(12), 'Expires'),
  el.credentialNumber(b(15, 220, 120, 8), textProps(11), 'Certificate no.'),
  el.signedBy(b(15, 255, 120, 6), textProps(10)),
  el.verifyNotice(b(15, 264, 120, 6), textProps(8)),
  qr(b(160, 245, 35, 35)),
]);

const mk = (id: BuiltInId, kind: Kind, name: string, template: Template): BuiltIn => ({
  id,
  kind,
  canvas: template.canvas,
  name,
  template,
});

export const BUILT_INS: readonly BuiltIn[] = [
  mk('id-classic', 'ID_CARD', 'Classic', idClassic),
  mk('id-band', 'ID_CARD', 'Colour band', idBand),
  mk('id-portrait', 'ID_CARD', 'Portrait', idPortrait),
  mk('cert-classic', 'CERTIFICATE', 'Classic', certClassic),
  mk('cert-modern', 'CERTIFICATE', 'Modern', certModern),
  mk('cert-portrait', 'CERTIFICATE', 'Portrait', certPortrait),
];

export const DEFAULT_BUILT_IN: Record<Kind, BuiltInId> = { ID_CARD: 'id-classic', CERTIFICATE: 'cert-classic' };

export const getBuiltIn = (id: string): BuiltIn | undefined => BUILT_INS.find((x) => x.id === id);

// Without a logo the header texts of four layouts would sit after an empty box (ADR 0052, T-147). Each entry gives the
// new x and width of institution-name and card-title. id-band and cert-modern keep their positions.
const NO_LOGO_HEADER: Partial<Record<BuiltInId, { x: number; width: number }>> = {
  'id-classic': { x: 3, width: 79 }, // logo left edge 3, right edge of the texts stays 82
  'id-portrait': { x: 3, width: 49 }, // right edge 52
  'cert-portrait': { x: 10, width: 190 }, // right edge 200
  'cert-classic': { x: 20, width: 257 }, // centred on the page, like the body
};

/**
 * A copy of a built-in template with the header texts laid out as if the logo box did not exist. Only for a built-in
 * drawn as shipped; a design the institution saved is never passed through here. Returns the same object when nothing changes.
 */
export function withoutLogoSpace(id: string, t: Template): Template {
  const m = NO_LOGO_HEADER[id as BuiltInId];
  if (!m) return t;
  const move = (e: Element): Element =>
    e.type === 'institutionName' || e.type === 'cardTitle' ? { ...e, x: m.x, width: m.width } : e;
  return { ...t, front: { ...t.front, elements: t.front.elements.map(move) } };
}

/** Fresh deep copy: callers may keep or mutate it. */
export const cloneTemplate = (t: Template): Template => JSON.parse(JSON.stringify(t)) as Template;

const sameJson = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a), kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  return ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && sameJson((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
};

/**
 * T-148 B1: the id of the shipped built-in whose content a validated template equals (key order does not matter), else
 * null. Picking a layout in the studio saves a copy; this lets the copy be drawn like the built-in. Any changed value
 * makes it null, so a design the institution edited is drawn exactly as saved.
 */
export function matchBuiltIn(t: Template): BuiltInId | null {
  for (const b of BUILT_INS) if (sameJson(b.template, t)) return b.id;
  return null;
}

export { CANVAS_SIZES_MM };
