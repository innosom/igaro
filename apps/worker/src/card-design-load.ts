// Which design draws a card, and the theme it is drawn with (T-077, ADR 0052 (b) "Scope and resolution").
// PUBLISHED design of the credential's type, else PUBLISHED design of its kind, else the built-in default of the kind.
// The stored template is validated again here with the shared package (defence in depth: the API validated it on save
// and publish, but a row is data and the worker never trusts it); anything that fails falls back to the built-in.
import type { PoolClient } from 'pg';
import type { Logger } from 'pino';
import {
  BUILT_INS,
  DEFAULT_BUILT_IN,
  DEFAULT_FONT,
  cloneTemplate,
  collectAssetIds,
  isFontId,
  validateTemplate,
  type AssetInfo,
  type CardTheme,
  type Kind,
  type Template,
} from '@igaro/card-design';
import type { WorkerObjectStorage } from './card-storage.js';
import { sniffImage, type CardImage } from './card-template.js';

export type DesignSource = 'type' | 'kind' | 'builtin';

export interface ThemeRow {
  primary_color: string;
  secondary_color: string;
  accent_color?: string | null;
  text_color?: string | null;
  background_color?: string | null;
  heading_font?: string | null;
  body_font?: string | null;
}

const HEX = /^#[0-9a-f]{6}$/;
const hex = (v: string | null | undefined, fallback: string): string => (typeof v === 'string' && HEX.test(v) ? v : fallback);

/** Theme of an institution row. Missing or invalid values fall back to the ADR 0052 migration defaults. */
export function themeFromRow(r: ThemeRow): CardTheme {
  const primary = hex(r.primary_color, '#1d4ed8');
  const secondary = hex(r.secondary_color, '#0f172a');
  return {
    primaryColor: primary,
    secondaryColor: secondary,
    accentColor: hex(r.accent_color, primary),
    textColor: hex(r.text_color, '#111111'),
    backgroundColor: hex(r.background_color, '#ffffff'),
    headingFont: isFontId(r.heading_font) ? r.heading_font : DEFAULT_FONT,
    bodyFont: isFontId(r.body_font) ? r.body_font : DEFAULT_FONT,
  };
}

export const builtInTemplate = (kind: Kind): Template => cloneTemplate(BUILT_INS.find((b) => b.id === DEFAULT_BUILT_IN[kind])!.template);

export interface ResolvedDesign {
  template: Template;
  source: DesignSource;
  designId: string | null;
  /** Object keys of the processed background assets (null = none). Only keys under the tenant's own prefix. */
  frontBgKey: string | null;
  backBgKey: string | null;
}

interface AssetRow {
  id: string;
  purpose: AssetInfo['purpose'];
  canvas: AssetInfo['canvas'];
  status: AssetInfo['status'];
  output_key: string | null;
}

/** The effective template for a slot, inside one tenant scope. Returns the built-in default when nothing valid is published. */
export async function resolveDesign(
  c: PoolClient,
  institutionId: string,
  kind: Kind,
  typeId: string | null,
  logger: Logger,
): Promise<ResolvedDesign> {
  const builtin: ResolvedDesign = { template: builtInTemplate(kind), source: 'builtin', designId: null, frontBgKey: null, backBgKey: null };
  const r = await c.query<{ id: string; credential_type_id: string | null; template: unknown }>(
    `SELECT id, credential_type_id, template FROM card_designs
      WHERE institution_id = $1 AND kind = $2::credential_kind AND status = 'PUBLISHED'
        AND (credential_type_id IS NULL OR credential_type_id = $3::uuid)
      ORDER BY (credential_type_id IS NULL) ASC LIMIT 1`,
    [institutionId, kind, typeId],
  );
  const row = r.rows[0];
  if (!row) return builtin;

  const ids = collectAssetIds(row.template);
  const assets = new Map<string, AssetInfo>();
  const keys = new Map<string, string | null>();
  if (ids.length > 0) {
    const a = await c.query<AssetRow>(
      `SELECT id, purpose, canvas, status, output_key FROM design_assets WHERE institution_id = $1 AND id = ANY($2::uuid[])`,
      [institutionId, ids],
    );
    for (const x of a.rows) {
      assets.set(x.id.toLowerCase(), { purpose: x.purpose, canvas: x.canvas, status: x.status, luminanceGrid: null });
      keys.set(x.id.toLowerCase(), x.output_key);
    }
  }
  const ctx = { kind, assets, attributeKeys: null } as const;
  let res = validateTemplate(structuredClone(row.template), ctx);
  if (!res.template && res.issues.length > 0 && res.issues.every((i) => i.code.startsWith('ASSET_'))) {
    // A background that is no longer usable must not take the whole card down: draw the design without it.
    const t = structuredClone(row.template) as { front?: { backgroundAssetId?: unknown }; back?: { backgroundAssetId?: unknown } | null };
    if (t.front) t.front.backgroundAssetId = null;
    if (t.back) t.back.backgroundAssetId = null;
    logger.warn({ institutionId, designId: row.id, codes: [...new Set(res.issues.map((i) => i.code))] }, 'card design background unusable, drawn without it');
    res = validateTemplate(t, ctx);
  }
  if (!res.template) {
    logger.warn({ institutionId, designId: row.id, codes: [...new Set(res.issues.map((i) => i.code))].slice(0, 10) }, 'published card design failed validation, built-in used');
    return builtin;
  }
  const t = res.template;
  const keyOf = (id: string | null): string | null => {
    const k = id ? keys.get(id.toLowerCase()) ?? null : null;
    return k && k.startsWith(`institutions/${institutionId}/design-assets/`) ? k : null;
  };
  return {
    template: t,
    source: row.credential_type_id ? 'type' : 'kind',
    designId: row.id,
    frontBgKey: keyOf(t.front.backgroundAssetId),
    backBgKey: t.back ? keyOf(t.back.backgroundAssetId) : null,
  };
}

const BG_MAX_BYTES = 25 * 1024 * 1024;
const LOGO_MAX_BYTES = 4 * 1024 * 1024;

/** A processed asset: always a PNG written by design.asset.process; anything else is ignored. */
export async function loadAssetPng(storage: WorkerObjectStorage, key: string | null, max = BG_MAX_BYTES): Promise<CardImage | null> {
  if (!key) return null;
  const bytes = await storage.get(key, max);
  return bytes && sniffImage(bytes) === 'image/png' ? { mime: 'image/png', bytes } : null;
}

/** A logo object, only when its key is under the tenant's own logo prefix (ADR 0028). */
export async function loadLogo(storage: WorkerObjectStorage, institutionId: string, key: string | null, dir: 'logo' | 'logo-dark'): Promise<CardImage | null> {
  if (!key || !key.startsWith(`institutions/${institutionId}/${dir}/`)) return null;
  const bytes = await storage.get(key, LOGO_MAX_BYTES);
  const mime = bytes ? sniffImage(bytes) : null;
  return bytes && mime ? { mime, bytes } : null;
}
