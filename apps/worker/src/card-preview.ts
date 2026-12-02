// card.preview (T-077, ADR 0052 (c) "Preview"). Renders a stored template with FIXED sample data and a diagonal
// "SAMPLE - NOT VALID" watermark, so a preview can never pass for a card: no real holder, no real credential, a QR that
// encodes `<VERIFY_BASE_URL>/v/AAAAAAAAAAAAAAAAAAAAAA` (NOT_FOUND). The template stays in the tenant-scoped
// `card_design_previews` row (the job carries ids only). Output: institutions/<id>/design-previews/<previewId>.png and
// -back.png; the row and the objects are removed by the sweep an hour after creation.
//
// The same composer as card.render draws it, so what the admin sees is what a card will look like.
import type { Pool, PoolClient } from 'pg';
import type { Logger } from 'pino';
import {
  PREVIEW_WATERMARK,
  SAMPLE_CREDENTIAL_NUMBER,
  SAMPLE_HOLDER_NAME,
  collectAssetIds,
  sampleAttributes,
  sampleVerifyUrl,
  validateTemplate,
  type AssetInfo,
  type Element,
  type Kind,
} from '@igaro/card-design';
import { composeCardHtml } from './card-compose.js';
import { loadAssetPng, loadLogo, themeFromRow, type ThemeRow } from './card-design-load.js';
import { parseCardPreviewJobData, previewStorageKeys } from './card-design-job.js';
import { defaultFonts, inTenantScope, type CardRenderer } from './card-render.js';
import type { WorkerObjectStorage } from './card-storage.js';
import type { FontLoader } from './card-fonts.js';

export interface CardPreviewDeps {
  pool: Pool;
  storage: WorkerObjectStorage;
  renderer: CardRenderer;
  verifyBaseUrl: string;
  fonts?: FontLoader;
  logger: Logger;
  /** Tests connect as the owner and switch with SET LOCAL ROLE. Production connects as igaro_worker. */
  assumeRole?: string;
}

export type CardPreviewOutcome = 'ready' | 'skipped_missing' | 'skipped_done' | 'failed_invalid';

interface PreviewRow extends ThemeRow {
  status: 'PENDING' | 'READY' | 'FAILED';
  kind: Kind;
  credential_type_id: string | null;
  template: unknown;
  inst_name: string;
  card_title: string | null;
  logo_key: string | null;
  logo_dark_key: string | null;
  type_name: string | null;
  attribute_schema: unknown;
}

interface AttrDef {
  key: string;
  label: string;
  type: 'string' | 'date' | 'number';
}

function attrDefs(schema: unknown): AttrDef[] {
  if (!Array.isArray(schema)) return [];
  const out: AttrDef[] = [];
  for (const a of schema.slice(0, 100)) {
    const d = a as { key?: unknown; label?: unknown; type?: unknown } | null;
    if (d && typeof d.key === 'string' && typeof d.label === 'string' && d.label.trim()) {
      out.push({ key: d.key, label: d.label.slice(0, 200), type: d.type === 'date' || d.type === 'number' ? d.type : 'string' });
    }
  }
  return out;
}

const elementsOf = (t: { front?: { elements?: Element[] }; back?: { elements?: Element[] } | null }): Element[] => [
  ...(t.front?.elements ?? []),
  ...(t.back?.elements ?? []),
];

export async function runCardPreview(deps: CardPreviewDeps, data: unknown): Promise<CardPreviewOutcome> {
  const job = parseCardPreviewJobData(data);
  const { logger } = deps;

  const loaded = await inTenantScope(deps, job.institutionId, async (c) => {
    const r = await c.query<PreviewRow>(
      `SELECT p.status, p.kind, p.credential_type_id, p.template,
              i.name AS inst_name, i.card_title, i.logo_key, i.logo_dark_key, i.primary_color, i.secondary_color,
              i.accent_color, i.text_color, i.background_color, i.heading_font, i.body_font,
              t.name AS type_name, t.attribute_schema
         FROM card_design_previews p
         JOIN institutions i ON i.id = p.institution_id
         LEFT JOIN credential_types t ON t.institution_id = p.institution_id AND t.id = p.credential_type_id
        WHERE p.id = $1 AND p.institution_id = $2 AND p.expires_at > now()`,
      [job.previewId, job.institutionId],
    );
    const row = r.rows[0];
    if (!row) return null;
    const ids = collectAssetIds(row.template);
    const assets = new Map<string, AssetInfo>();
    const keys = new Map<string, string | null>();
    if (ids.length > 0) {
      const a = await c.query<{ id: string; purpose: AssetInfo['purpose']; canvas: AssetInfo['canvas']; status: AssetInfo['status']; output_key: string | null }>(
        `SELECT id, purpose, canvas, status, output_key FROM design_assets WHERE institution_id = $1 AND id = ANY($2::uuid[])`,
        [job.institutionId, ids],
      );
      for (const x of a.rows) {
        assets.set(x.id.toLowerCase(), { purpose: x.purpose, canvas: x.canvas, status: x.status, luminanceGrid: null });
        keys.set(x.id.toLowerCase(), x.output_key);
      }
    }
    return { row, assets, keys };
  });
  if (!loaded) {
    logger.info({ institutionId: job.institutionId, previewId: job.previewId }, 'card preview skipped, no such preview');
    return 'skipped_missing';
  }
  const { row, assets, keys } = loaded;
  if (row.status !== 'PENDING') return 'skipped_done';

  const defs = attrDefs(row.attribute_schema);
  const checked = validateTemplate(structuredClone(row.template), {
    kind: row.kind,
    assets,
    attributeKeys: row.credential_type_id ? defs.map((d) => d.key) : null,
  });
  const template = checked.template;
  if (!template) {
    // The API validated this on save; a stored template that no longer passes (an asset was deleted meanwhile) is a final failure.
    logger.warn({ institutionId: job.institutionId, previewId: job.previewId, codes: [...new Set(checked.issues.map((i) => i.code))].slice(0, 10) }, 'card preview template invalid');
    await markPreview(deps, job.institutionId, job.previewId, 'FAILED');
    return 'failed_invalid';
  }

  const keyOf = (id: string | null): string | null => {
    const k = id ? keys.get(id.toLowerCase()) ?? null : null;
    return k && k.startsWith(`institutions/${job.institutionId}/design-assets/`) ? k : null;
  };
  const [logo, logoDark, frontBg, backBg] = await Promise.all([
    loadLogo(deps.storage, job.institutionId, row.logo_key, 'logo'),
    loadLogo(deps.storage, job.institutionId, row.logo_dark_key, 'logo-dark'),
    loadAssetPng(deps.storage, keyOf(template.front.backgroundAssetId)),
    loadAssetPng(deps.storage, template.back ? keyOf(template.back.backgroundAssetId) : null),
  ]);

  const attributes = sampleAttributes(defs);
  for (const e of elementsOf(template)) if (e.type === 'attribute' && !Object.hasOwn(attributes, e.key)) attributes[e.key] = `Sample ${e.key}`;
  const labels = Object.fromEntries(defs.map((d) => [d.key, d.label]));

  const composed = composeCardHtml({
    template,
    theme: themeFromRow(row),
    data: {
      institutionName: row.inst_name,
      cardTitle: row.card_title,
      typeName: row.type_name ?? (row.kind === 'ID_CARD' ? 'Sample ID card' : 'Sample certificate'),
      holderName: SAMPLE_HOLDER_NAME,
      idNumber: 'SAMPLE-ID',
      credentialNumber: SAMPLE_CREDENTIAL_NUMBER,
      issuedAt: '2026-01-15',
      expiresAt: '2027-01-15',
      attributes,
      attributeLabels: labels,
    },
    verifyUrl: sampleVerifyUrl(deps.verifyBaseUrl),
    images: { logo, logoDark, photo: null, frontBg, backBg },
    bleedMm: 0,
    fonts: deps.fonts ?? defaultFonts(logger),
    watermark: PREVIEW_WATERMARK,
  });
  const rendered = await deps.renderer.render({
    html: composed.html,
    canvas: template.canvas,
    bleedMm: 0,
    hasBack: template.back !== null,
    pdf: false,
  });
  const out = previewStorageKeys(job.institutionId, job.previewId);
  await deps.storage.put(out.front, rendered.png, 'image/png');
  if (rendered.backPng) await deps.storage.put(out.back, rendered.backPng, 'image/png');
  // The sweep may have removed the row while Chrome was drawing; re-check and take our files back rather than leave orphans.
  const stillThere = await inTenantScope(deps, job.institutionId, async (c) => {
    const r = await c.query(`SELECT 1 FROM card_design_previews WHERE id = $1 AND institution_id = $2`, [job.previewId, job.institutionId]);
    return (r.rowCount ?? 0) > 0;
  });
  if (!stillThere) {
    await deps.storage.delete(out.front);
    await deps.storage.delete(out.back);
    logger.info({ institutionId: job.institutionId, previewId: job.previewId }, 'card preview skipped, removed while rendering');
    return 'skipped_missing';
  }
  await markPreview(deps, job.institutionId, job.previewId, 'READY');
  logger.info(
    { institutionId: job.institutionId, previewId: job.previewId, blockedRequests: rendered.blockedRequests, shrunk: rendered.fit.shrunk, truncated: rendered.fit.truncated },
    'card preview rendered',
  );
  return 'ready';
}

async function markPreview(deps: Pick<CardPreviewDeps, 'pool' | 'assumeRole'>, institutionId: string, previewId: string, status: 'READY' | 'FAILED'): Promise<void> {
  await inTenantScope(deps, institutionId, async (c) => {
    await c.query(`UPDATE card_design_previews SET status = $3::card_preview_status WHERE id = $1 AND institution_id = $2 AND status = 'PENDING'`, [
      previewId,
      institutionId,
      status,
    ]);
  });
}

/** Last attempt failed for an infrastructure reason: end the preview so the dashboard stops waiting. */
export async function failCardPreview(deps: Pick<CardPreviewDeps, 'pool' | 'assumeRole'>, data: unknown): Promise<void> {
  const job = parseCardPreviewJobData(data);
  await markPreview(deps, job.institutionId, job.previewId, 'FAILED');
}

/**
 * Remove previews past their hour: the output objects first (a missing object is fine), then the row. Expired rows are
 * found in platform scope (SELECT only), deleted in each tenant's own scope. Returns the number of rows removed.
 */
export async function sweepExpiredPreviews(deps: Pick<CardPreviewDeps, 'pool' | 'storage' | 'logger' | 'assumeRole'>, limit = 200): Promise<number> {
  const c = await deps.pool.connect();
  let due: { id: string; institution_id: string }[];
  try {
    await c.query('BEGIN');
    await scopeRole(c, deps.assumeRole);
    await c.query(`SELECT set_config('app.is_platform_admin', 'true', true)`);
    due = (await c.query<{ id: string; institution_id: string }>(
      `SELECT id, institution_id FROM card_design_previews WHERE expires_at <= now() ORDER BY expires_at LIMIT $1`,
      [limit],
    )).rows;
    await c.query('COMMIT');
  } catch (e) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    c.release();
  }
  let removed = 0;
  for (const p of due) {
    const keys = previewStorageKeys(p.institution_id, p.id);
    await deps.storage.delete(keys.front);
    await deps.storage.delete(keys.back);
    removed += await inTenantScope(deps, p.institution_id, async (t) => {
      const r = await t.query(`DELETE FROM card_design_previews WHERE id = $1 AND institution_id = $2 AND expires_at <= now()`, [p.id, p.institution_id]);
      return r.rowCount ?? 0;
    });
  }
  return removed;
}

async function scopeRole(c: PoolClient, role: string | undefined): Promise<void> {
  if (!role) return;
  if (!/^[a-z_][a-z0-9_]*$/.test(role)) throw new Error('invalid role name');
  await c.query(`SET LOCAL ROLE ${role}`);
}
