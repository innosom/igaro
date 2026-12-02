// Branding studio logic (T-078, ADR 0052): API shapes, theme checks, logo colour suggestions, template editing helpers,
// the findings shown in the editor. Pure functions, no React, no network: unit-tested. All rules come from
// @igaro/card-design so the editor, the API and the worker cannot disagree.
import {
  BUILT_INS,
  CANVAS_SIZES_MM,
  FONT_IDS,
  HEX_RE,
  MIN_NON_TEXT_RATIO,
  MIN_TEXT_RATIO,
  SAMPLE_CREDENTIAL_NUMBER,
  SAMPLE_HOLDER_NAME,
  contrastRatio,
  publishIssues,
  sampleAttributes,
  validateTemplate,
  type AssetInfo,
  type Canvas,
  type CardData,
  type Element,
  type FontId,
  type Issue,
  type Kind,
  type Side,
  type Template,
  type Theme,
} from '@igaro/card-design/browser';
import type { Box } from './studio-geometry';

// ---- API shapes (docs/api.md "Branding studio") ----

export interface ThemeWarning {
  code: string;
  fields: string[];
  ratio: number;
}
export interface ThemeView extends Theme {
  headingFont: FontId;
  bodyFont: FontId;
  hasLogo: boolean;
  hasLogoDark: boolean;
  logoAssetId: string | null;
  logoDarkAssetId: string | null;
  updatedAt: string;
  warnings: ThemeWarning[];
}

export type AssetPurpose = 'LOGO' | 'LOGO_DARK' | 'BACKGROUND';
export interface AssetView {
  id: string;
  purpose: AssetPurpose;
  canvas: Canvas | null;
  sourceType: 'PNG' | 'JPEG' | 'WEBP' | 'SVG' | 'PDF';
  status: 'PROCESSING' | 'READY' | 'REJECTED';
  rejectionCode: string | null;
  originalFilename: string | null;
  widthPx: number | null;
  heightPx: number | null;
  createdAt: string;
  processedAt: string | null;
}

export interface DesignView {
  id: string;
  kind: Kind;
  credentialTypeId: string | null;
  version: number;
  status: 'DRAFT' | 'PUBLISHED' | 'ARCHIVED';
  revision: number;
  template?: Template;
  templateSha256: string;
  createdAt: string;
  updatedAt: string;
  publishedAt: string | null;
  warnings: Issue[];
}

export interface EffectiveView {
  source: 'TYPE' | 'KIND' | 'BUILT_IN';
  design?: DesignView;
  builtInId?: string;
  template: Template;
}

export interface PreviewView {
  status: 'PENDING' | 'READY' | 'FAILED';
  warnings: Issue[];
  front?: string;
  back?: string;
}

// ---- Fonts ----

export const FONT_OPTIONS: { id: FontId; label: string; note: string; family: string }[] = [
  { id: 'montserrat', label: 'Montserrat', note: 'Geometric sans', family: "'Montserrat'" },
  { id: 'inter', label: 'Inter', note: 'Neutral sans', family: "'Inter'" },
  { id: 'roboto', label: 'Roboto', note: 'Friendly sans', family: "'Roboto'" },
  { id: 'lato', label: 'Lato', note: 'Warm sans', family: "'Lato'" },
  { id: 'open-sans', label: 'Open Sans', note: 'Humanist sans', family: "'Open Sans'" },
  { id: 'poppins', label: 'Poppins', note: 'Rounded geometric sans', family: "'Poppins'" },
  { id: 'noto-sans', label: 'Noto Sans', note: 'Default, widest alphabet coverage', family: "'Noto Sans'" },
  { id: 'merriweather', label: 'Merriweather', note: 'Serif', family: "'Merriweather'" },
  { id: 'playfair-display', label: 'Playfair Display', note: 'Serif for certificates', family: "'Playfair Display'" },
  { id: 'amiri', label: 'Amiri', note: 'Arabic', family: "'Amiri'" },
];

/** CSS font-family list. Same fallback chain as the renderer: chosen font, Noto Sans, Amiri, then a system font. */
export function fontStack(id: string): string {
  const f = FONT_OPTIONS.find((o) => o.id === id) ?? FONT_OPTIONS.find((o) => o.id === 'noto-sans')!;
  const chain = [f.family, "'Noto Sans'", "'Amiri'"];
  return [...new Set(chain)].join(', ') + ', ui-sans-serif, system-ui, sans-serif';
}

export const isKnownFont = (v: unknown): v is FontId => typeof v === 'string' && (FONT_IDS as readonly string[]).includes(v);

// ---- Colours ----

/** `#abc`, `ABCDEF`, `#ABCDEF` -> `#rrggbb` lower-case; anything else null. */
export function normaliseHex(input: string): string | null {
  let s = input.trim().toLowerCase();
  if (!s.startsWith('#')) s = '#' + s;
  if (/^#[0-9a-f]{3}$/.test(s)) s = '#' + [...s.slice(1)].map((c) => c + c).join('');
  return HEX_RE.test(s) ? s : null;
}

export type ThemeField = 'primaryColor' | 'secondaryColor' | 'accentColor' | 'textColor' | 'backgroundColor';
export const THEME_FIELDS: { key: ThemeField; label: string; hint: string }[] = [
  { key: 'primaryColor', label: 'Primary colour', hint: 'Header bars and bands' },
  { key: 'secondaryColor', label: 'Secondary colour', hint: 'Supporting areas' },
  { key: 'accentColor', label: 'Accent colour', hint: 'Lines and highlights' },
  { key: 'textColor', label: 'Text colour', hint: 'Body text on the background colour' },
  { key: 'backgroundColor', label: 'Background colour', hint: 'Page and card background' },
];

export interface ThemeProblem {
  field: ThemeField;
  /** `error` blocks saving (the API answers 400 LOW_CONTRAST); `warning` is advice only. */
  level: 'error' | 'warning';
  ratio: number;
  message: string;
}

const fmt = (r: number): string => r.toFixed(2) + ':1';

/** Live contrast checks, the same rules as the API: text on background 4.5:1 (blocking), other colours 3:1 (advice). */
export function themeProblems(t: Theme): ThemeProblem[] {
  const out: ThemeProblem[] = [];
  try {
    const text = contrastRatio(t.textColor, t.backgroundColor);
    if (text < MIN_TEXT_RATIO) {
      out.push({
        field: 'textColor',
        level: 'error',
        ratio: text,
        message: `Text colour on the background is ${fmt(text)}. It needs at least 4.5:1 to be readable.`,
      });
    }
    for (const f of ['primaryColor', 'secondaryColor', 'accentColor'] as const) {
      const r = contrastRatio(t[f], t.backgroundColor);
      if (r < MIN_NON_TEXT_RATIO) {
        out.push({
          field: f,
          level: 'warning',
          ratio: r,
          message: `This colour against the background is ${fmt(r)}. Shapes and lines should reach at least 3:1.`,
        });
      }
    }
  } catch {
    // An invalid hex value is reported by the field itself.
  }
  return out;
}

export const hasBlockingThemeProblem = (t: Theme): boolean => themeProblems(t).some((p) => p.level === 'error');

/**
 * "Use colours from my logo": the most common colours in an image's pixels (RGBA bytes). Transparent, near-white and
 * near-black pixels are ignored (they are rarely brand colours), similar colours are merged by quantising to 4 bits a
 * channel, and the result is the average real colour of each of the biggest buckets.
 */
export function suggestColours(rgba: ArrayLike<number>, max = 5): string[] {
  const buckets = new Map<number, { n: number; r: number; g: number; b: number }>();
  for (let i = 0; i + 3 < rgba.length; i += 4) {
    const r = rgba[i]!;
    const g = rgba[i + 1]!;
    const b = rgba[i + 2]!;
    const a = rgba[i + 3]!;
    if (a < 128) continue;
    const mx = Math.max(r, g, b);
    const mn = Math.min(r, g, b);
    if (mn > 235 || mx < 25) continue;
    const key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
    const e = buckets.get(key) ?? { n: 0, r: 0, g: 0, b: 0 };
    e.n += 1;
    e.r += r;
    e.g += g;
    e.b += b;
    buckets.set(key, e);
  }
  const hex = (v: number): string => Math.round(v).toString(16).padStart(2, '0');
  const sorted = [...buckets.values()].sort((a, b) => b.n - a.n);
  const out: string[] = [];
  for (const e of sorted) {
    const c = `#${hex(e.r / e.n)}${hex(e.g / e.n)}${hex(e.b / e.n)}`;
    // Skip near-duplicates of a colour already chosen.
    if (out.some((o) => colourDistance(o, c) < 48)) continue;
    out.push(c);
    if (out.length >= max) break;
  }
  return out;
}

function colourDistance(a: string, b: string): number {
  const p = (h: string, i: number): number => parseInt(h.slice(i, i + 2), 16);
  return Math.hypot(p(a, 1) - p(b, 1), p(a, 3) - p(b, 3), p(a, 5) - p(b, 5));
}

// ---- Uploads ----

export const ACCEPTED_BACKGROUND_TYPES = 'PNG, JPG, WebP, SVG or PDF';
export const ACCEPTED_LOGO_TYPES = 'PNG, JPG, WebP or SVG';
export const BACKGROUND_ACCEPT = 'image/png,image/jpeg,image/webp,image/svg+xml,application/pdf,.png,.jpg,.jpeg,.webp,.svg,.pdf';
export const LOGO_ACCEPT = 'image/png,image/jpeg,image/webp,image/svg+xml,.png,.jpg,.jpeg,.webp,.svg';
export const MAX_ASSET_BYTES = 10 * 1024 * 1024;

/**
 * Early, friendly check before an upload. The API still decides from the file's bytes; the extension is only a hint to
 * save a round trip. Returns an error message or null.
 */
export function checkUploadFile(file: { name: string; size: number }, purpose: AssetPurpose): string | null {
  if (file.size === 0) return 'This file is empty.';
  if (file.size > MAX_ASSET_BYTES) return 'This file is larger than 10 MB. Reduce its size and try again.';
  const ext = /\.([a-z0-9]{1,5})$/i.exec(file.name)?.[1]?.toLowerCase() ?? '';
  const ok = purpose === 'BACKGROUND' ? ['png', 'jpg', 'jpeg', 'webp', 'svg', 'pdf'] : ['png', 'jpg', 'jpeg', 'webp', 'svg'];
  if (!ok.includes(ext)) {
    return `This file type is not supported. Accepted: ${purpose === 'BACKGROUND' ? ACCEPTED_BACKGROUND_TYPES : ACCEPTED_LOGO_TYPES}. Export your design as PDF or PNG and upload that file.`;
  }
  return null;
}

const REJECTION_TEXT: Record<string, string> = {
  IMAGE_INVALID: 'The image could not be read. Export it again as PNG or JPG.',
  IMAGE_TOO_LARGE: 'The image is too large (over 6000 px on a side). Reduce its size.',
  SVG_INVALID: 'The SVG could not be read. Export it again, or use PNG.',
  SVG_UNSAFE: 'The SVG contains scripts, links or embedded content that are not allowed. Export a plain SVG or use PNG.',
  PDF_INVALID: 'The PDF could not be read. Export it again.',
  PDF_ENCRYPTED: 'The PDF is password protected. Export an unprotected copy.',
  PDF_TOO_COMPLEX: 'The PDF is too complex to process. Export a simpler copy, or a PNG.',
  ASSET_CONTAINS_QR: 'The design contains a QR code. Remove it: the only QR on a card is the iGARO verification code.',
};
export function rejectionText(code: string | null): string {
  return (code && REJECTION_TEXT[code]) || 'This file was rejected. Export your design as PDF or PNG and try again.';
}

// ---- Findings (publish rules) ----

const ISSUE_TEXT: Record<string, string> = {
  QR_TOO_SMALL: 'The QR code is smaller than 20 mm. Make it bigger so it scans when printed.',
  QR_OVERLAP: 'Another element covers the QR code or its quiet zone. Move it away.',
  QR_TOO_CLOSE_TO_EDGE: 'The QR code is closer than 1 mm to the edge of the card.',
  QR_LOW_CONTRAST: 'The QR code colour is too light. It needs at least 4.5:1 against white.',
  NOTICE_NOT_WITH_QR: 'The "Verify only at" line must be on the same side as the QR code.',
  NOTICE_COVERED: 'Another element covers the "Verify only at" line.',
  REQUIRED_ELEMENT_MISSING: 'A required element is hidden or missing (holder name, credential number, and the photo on an ID card).',
  FONT_TOO_SMALL: 'This text is too small to read when printed (name, number and verify line need 6 pt, others 5 pt).',
  LOW_CONTRAST: 'This text does not have enough contrast (4.5:1) against what is behind it.',
  QR_COUNT: 'There must be exactly one QR code.',
  QR_ON_BACK: 'The QR code must be on the front.',
  QR_NOT_SQUARE: 'The QR code must be square.',
  NOTICE_COUNT: 'There must be exactly one "Verify only at" line.',
  HIDDEN_REQUIRED: 'The QR code and the "Verify only at" line cannot be hidden.',
  PHOTO_RATIO: 'The photo frame must keep its 4:5 shape.',
  OUT_OF_BOUNDS: 'This element is outside the card.',
  TEXT_CONTAINS_URL: 'Static text may not contain a web address.',
  UNKNOWN_ATTRIBUTE: 'This field does not exist on the selected credential type.',
  ASSET_NOT_FOUND: 'The background file is missing. Upload it again.',
  ASSET_NOT_READY: 'The background file is still processing.',
  ASSET_CANVAS_MISMATCH: 'The background was prepared for a different card size.',
};
export function issueText(code: string): string {
  return ISSUE_TEXT[code] ?? 'This design has a problem (' + code.toLowerCase().replace(/_/g, ' ') + ').';
}

export const QR_CODES: ReadonlySet<string> = new Set([
  'QR_TOO_SMALL',
  'QR_OVERLAP',
  'QR_TOO_CLOSE_TO_EDGE',
  'QR_LOW_CONTRAST',
  'QR_COUNT',
  'QR_ON_BACK',
  'QR_NOT_SQUARE',
  'NOTICE_NOT_WITH_QR',
  'NOTICE_COVERED',
]);
export const isQrIssue = (code: string): boolean => QR_CODES.has(code);

export function assetInfos(assets: readonly AssetView[]): Map<string, AssetInfo> {
  const m = new Map<string, AssetInfo>();
  for (const a of assets) m.set(a.id.toLowerCase(), { purpose: a.purpose, canvas: a.canvas, status: a.status, luminanceGrid: null });
  return m;
}

export interface EditorFindings {
  /** Block saving (the API would answer 400 INVALID_TEMPLATE). */
  save: Issue[];
  /** Block publishing. */
  publish: Issue[];
}

/**
 * Findings for the template on screen. Contrast over a background image cannot be proved here (the luminance grid lives on
 * the server), so image-dependent LOW_CONTRAST is judged against the side colour only; the server's `warnings` after a save
 * are the authority and are merged by the caller.
 */
export function editorFindings(t: Template, kind: Kind, theme: Theme, assets: readonly AssetView[], attributeKeys: readonly string[] | null): EditorFindings {
  const infos = assetInfos(assets);
  let save: Issue[] = [];
  let publish: Issue[] = [];
  try {
    save = validateTemplate(t, { kind, assets: infos, attributeKeys }).issues;
    if (save.length === 0) {
      // Background-dependent contrast is the server's call: judge as if there were no image.
      const bare: Template = { ...t, front: { ...t.front, backgroundAssetId: null }, back: t.back ? { ...t.back, backgroundAssetId: null } : null };
      publish = publishIssues(bare, { kind, theme, assets: new Map() });
    }
  } catch {
    save = [{ path: 'template', code: 'INVALID_VALUE' }];
  }
  return { save, publish };
}

/** Merge local and server findings, one entry per (path, code). */
export function mergeIssues(...lists: readonly (readonly Issue[])[]): Issue[] {
  const seen = new Set<string>();
  const out: Issue[] = [];
  for (const l of lists) {
    for (const i of l) {
      const k = i.path + '|' + i.code;
      if (!seen.has(k)) {
        seen.add(k);
        out.push(i);
      }
    }
  }
  return out;
}

/** Ids of the elements that have a finding, for highlighting. */
export const issueElementIds = (issues: readonly Issue[]): Set<string> => new Set(issues.flatMap((i) => (i.elementId ? [i.elementId] : [])));

export interface PublishGate {
  allowed: boolean;
  reasons: string[];
}

/** Publish is allowed only for a saved, clean draft. QR findings are listed first. */
export function publishGate(opts: { hasDraft: boolean; dirty: boolean; issues: readonly Issue[]; busy: boolean }): PublishGate {
  const reasons: string[] = [];
  if (!opts.hasDraft) reasons.push('There is no draft to publish.');
  if (opts.dirty) reasons.push('Save the draft first. Publishing uses the saved version.');
  const sorted = [...opts.issues].sort((a, b) => Number(isQrIssue(b.code)) - Number(isQrIssue(a.code)));
  for (const i of sorted) reasons.push(issueText(i.code));
  return { allowed: opts.hasDraft && !opts.dirty && opts.issues.length === 0 && !opts.busy, reasons: [...new Set(reasons)] };
}

export const PUBLISH_CONFIRM_TEXT = 'Existing active cards will be re-made with this design.';

// ---- Template editing ----

export type SideName = 'front' | 'back';

export const canvasSize = (t: Template): { width: number; height: number } => CANVAS_SIZES_MM[t.canvas];

export function getSide(t: Template, side: SideName): Side | null {
  return side === 'front' ? t.front : t.back;
}

function mapSide(t: Template, side: SideName, f: (s: Side) => Side): Template {
  if (side === 'front') return { ...t, front: f(t.front) };
  return t.back ? { ...t, back: f(t.back) } : t;
}

/** Replace one element by id with a patch (shallow). Returns the same template if the id is unknown. */
export function patchElement(t: Template, side: SideName, id: string, patch: Record<string, unknown>): Template {
  return mapSide(t, side, (s) => ({ ...s, elements: s.elements.map((e) => (e.id === id ? ({ ...e, ...patch } as Element) : e)) }));
}

export function setElementBox(t: Template, side: SideName, id: string, box: Box): Template {
  return patchElement(t, side, id, { x: box.x, y: box.y, width: box.width, height: box.height });
}

/** The QR and the verify line can never be hidden. */
export const canHide = (e: Pick<Element, 'type'>): boolean => e.type !== 'qr' && e.type !== 'verifyNotice';

export function setHidden(t: Template, side: SideName, id: string, hidden: boolean): Template {
  const el = getSide(t, side)?.elements.find((e) => e.id === id);
  if (!el || !canHide(el)) return t;
  return patchElement(t, side, id, { hidden });
}

export function setSideColour(t: Template, side: SideName, colour: string): Template {
  return mapSide(t, side, (s) => ({ ...s, backgroundColor: colour }));
}

export function setSideBackground(t: Template, side: SideName, assetId: string | null): Template {
  return mapSide(t, side, (s) => ({ ...s, backgroundAssetId: assetId }));
}

/** Required height / width of the box, or null when the shape is free. Mirrors the validator (QR square, photo 4:5). */
export function lockedRatio(e: Pick<Element, 'type'>): number | null {
  return e.type === 'qr' ? 1 : e.type === 'photo' ? 1.25 : null;
}

export const isTextEl = (e: Element): e is Extract<Element, { maxLines: number }> => 'maxLines' in e && 'size' in e;

export const ELEMENT_LABELS: Record<Element['type'], string> = {
  logo: 'Logo',
  institutionName: 'Institution name',
  cardTitle: 'Card title',
  typeName: 'Credential type',
  holderName: 'Holder name',
  idNumber: 'ID number',
  credentialNumber: 'Credential number',
  attribute: 'Field',
  attributeList: 'Field list',
  issuedAt: 'Issue date',
  expiresAt: 'Expiry date',
  signedBy: 'Signed digitally by',
  verifyNotice: 'Verify only at line',
  text: 'Free text',
  photo: 'Photo',
  qr: 'QR code',
  rect: 'Shape',
  line: 'Line',
};

export function elementLabel(e: Element): string {
  if (e.type === 'attribute') return `Field: ${e.key}`;
  if (e.type === 'text') return `Text: ${e.content.slice(0, 20)}`;
  return ELEMENT_LABELS[e.type];
}

// ---- Built-in layouts ----

export function layoutsFor(kind: Kind) {
  return BUILT_INS.filter((b) => b.kind === kind);
}

// ---- Sample data for the live preview ----

export interface AttrDef {
  key: string;
  label: string;
  type: 'string' | 'date' | 'number';
}

export function sampleCardData(opts: {
  institutionName: string;
  cardTitle: string | null;
  typeName: string;
  defs: readonly AttrDef[];
  hasLogo: boolean;
  hasLogoDark: boolean;
  verifyHost: string;
}): CardData {
  return {
    institutionName: opts.institutionName,
    cardTitle: opts.cardTitle,
    typeName: opts.typeName,
    holderName: SAMPLE_HOLDER_NAME,
    idNumber: 'ID-12345',
    credentialNumber: SAMPLE_CREDENTIAL_NUMBER,
    issuedAt: '2026-01-15',
    expiresAt: '2027-01-14',
    attributes: sampleAttributes(opts.defs),
    attributeLabels: Object.fromEntries(opts.defs.map((d) => [d.key, d.label])),
    verifyHost: opts.verifyHost,
    has: { logo: opts.hasLogo, logoDark: opts.hasLogoDark, photo: false },
  };
}

/** Sentinel for the type scope select: a design for every type of the kind. */
export const ALL_TYPES = '*';

/**
 * Font size (mm) for an empty or hidden element's placeholder label so the text fits inside its own box:
 * at most 2.4 mm, at most half the box height, and narrow enough that the label (about 0.55 em per character)
 * fits the box width with a small margin. Never below 0.8 mm; anything still too long is clipped by the canvas.
 */
export function ghostFontSize(label: string, width: number, height: number): number {
  const byWidth = (Math.max(width - 1, 0.5) / Math.max(label.length, 1)) / 0.55;
  return Math.max(0.8, Math.min(2.4, height * 0.5, byWidth));
}

/**
 * True when `next` has a save-blocking finding that `prev` did not have (a duplicate id, a second QR, a box outside the card,
 * ...). Editor actions that restructure the design (paste, delete, arrange, align) go through this, so they can never turn a
 * saveable design into one the API would refuse. Findings are compared by code and element, not by path (paths shift when
 * elements are reordered).
 */
export function introducesIssues(prev: Template, next: Template, kind: Kind, assets: readonly AssetView[], attributeKeys: readonly string[] | null): boolean {
  const key = (i: Issue): string => `${i.code}|${i.elementId ?? i.path}`;
  const run = (t: Template): Set<string> => {
    try {
      return new Set(validateTemplate(t, { kind, assets: assetInfos(assets), attributeKeys }).issues.map(key));
    } catch {
      return new Set(['INVALID_VALUE|template']);
    }
  };
  const before = run(prev);
  for (const k of run(next)) if (!before.has(k)) return true;
  return false;
}
