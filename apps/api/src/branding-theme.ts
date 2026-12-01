// Institution theme (T-075, ADR 0052 (a)): GET/PATCH /institution/theme. Institution Admin only; the institution is the
// session's. Colours and fonts live on the institutions row; logos are chosen from READY design assets. Branding is
// outside every signed payload, token and QR (invariant 1): this module never reads or writes credentials.
import { contrastRatio, HEX_RE, FONT_IDS, isFontId, MIN_NON_TEXT_RATIO, MIN_TEXT_RATIO } from '@igaro/card-design';
import type { FastifyBaseLogger, FastifyInstance, FastifyRequest } from 'fastify';
import { appendAudit } from './audit.js';
import {
  BrandingLimiter,
  badRequest,
  enqueueRerenderAfterCommit,
  loadTheme,
  publishedDesignBreaks,
  strictBody,
  tenantScope,
  themeBreaksDesign,
  type ThemeRow,
} from './branding-common.js';
import { isUuid, type Db, type TenantSession } from './db.js';
import { AppError, NotFoundError } from './errors.js';
import { assertInstitutionActive } from './institution-guard.js';
import type { CardRerenderQueue } from './notifications.js';
import type { ObjectStorage } from './storage.js';

const COLOUR_COLUMNS = {
  primaryColor: 'primary_color',
  secondaryColor: 'secondary_color',
  accentColor: 'accent_color',
  textColor: 'text_color',
  backgroundColor: 'background_color',
} as const;
type ColourKey = keyof typeof COLOUR_COLUMNS;
const COLOUR_KEYS = Object.keys(COLOUR_COLUMNS) as ColourKey[];
const THEME_KEYS = [...COLOUR_KEYS, 'headingFont', 'bodyFont', 'logoAssetId', 'logoDarkAssetId'] as const;

export interface ThemePatch {
  colours: Partial<Record<ColourKey, string>>;
  headingFont?: string;
  bodyFont?: string;
  logoAssetId?: string | null;
  logoDarkAssetId?: string | null;
}

export function parseThemePatch(body: unknown): ThemePatch {
  const b = strictBody(body, THEME_KEYS);
  const out: ThemePatch = { colours: {} };
  for (const k of COLOUR_KEYS) {
    if (!(k in b)) continue;
    const v = b[k];
    // Lower-casing is accepted on input ("returns them lower-cased"); anything but #rrggbb is refused.
    if (typeof v !== 'string' || !HEX_RE.test(v.toLowerCase()) || v.length !== 7) {
      throw badRequest('INVALID_COLOR', 'Colours must be #rrggbb');
    }
    out.colours[k] = v.toLowerCase();
  }
  for (const k of ['headingFont', 'bodyFont'] as const) {
    if (!(k in b)) continue;
    if (!isFontId(b[k])) throw badRequest('UNKNOWN_FONT', `Font must be one of: ${FONT_IDS.join(', ')}`);
    out[k] = b[k] as string;
  }
  for (const k of ['logoAssetId', 'logoDarkAssetId'] as const) {
    if (!(k in b)) continue;
    const v = b[k];
    if (v !== null && typeof v !== 'string') throw badRequest('BAD_REQUEST', 'Invalid request');
    out[k] = v === null ? null : isUuid(v) ? v.toLowerCase() : 'invalid'; // malformed = unknown = 404, decided in the transaction
  }
  if (Object.keys(b).length === 0) throw badRequest('BAD_REQUEST', 'Nothing to update');
  return out;
}

export interface ThemeView {
  primaryColor: string;
  secondaryColor: string;
  accentColor: string;
  textColor: string;
  backgroundColor: string;
  headingFont: string;
  bodyFont: string;
  hasLogo: boolean;
  hasLogoDark: boolean;
  logoAssetId: string | null;
  logoDarkAssetId: string | null;
  updatedAt: string;
  warnings: { code: string; fields: string[]; ratio: number }[];
}

const round2 = (n: number): number => Math.round(n * 100) / 100;

export function toThemeView(t: ThemeRow): ThemeView {
  const warnings: ThemeView['warnings'] = [];
  for (const k of ['primaryColor', 'secondaryColor', 'accentColor'] as const) {
    const ratio = contrastRatio(t[k], t.backgroundColor);
    if (ratio < MIN_NON_TEXT_RATIO) warnings.push({ code: 'LOW_NON_TEXT_CONTRAST', fields: [k, 'backgroundColor'], ratio: round2(ratio) });
  }
  return {
    primaryColor: t.primaryColor,
    secondaryColor: t.secondaryColor,
    accentColor: t.accentColor,
    textColor: t.textColor,
    backgroundColor: t.backgroundColor,
    headingFont: t.headingFont,
    bodyFont: t.bodyFont,
    hasLogo: t.logoKey !== null,
    hasLogoDark: t.logoDarkKey !== null,
    logoAssetId: t.logoAssetId,
    logoDarkAssetId: t.logoDarkAssetId,
    updatedAt: t.updatedAt.toISOString(),
    warnings,
  };
}

export class ThemeRepository {
  constructor(
    private readonly db: Db,
    private readonly session: TenantSession,
    private readonly ipHash: string | null = null,
  ) {}

  async get(): Promise<ThemeView> {
    return this.db.withTenant(this.session, async (c) => {
      const t = await loadTheme(c);
      if (!t) throw new NotFoundError();
      return toThemeView(t);
    });
  }

  /** Apply a patch. `rerender` is true when something that changes how cards look was changed. */
  async update(patch: ThemePatch): Promise<{ view: ThemeView; rerender: boolean; orphanedKeys: string[] }> {
    return this.db.withTenant(this.session, async (c) => {
      await assertInstitutionActive(c);
      const cur = await loadTheme(c, true);
      if (!cur) throw new NotFoundError();

      const next: ThemeRow = { ...cur };
      const sets: string[] = [];
      const params: unknown[] = [];
      const set = (col: string, v: unknown) => {
        params.push(v);
        sets.push(`${col} = $${params.length}`);
      };
      const changedFields: string[] = [];
      const values: Record<string, unknown> = {};

      for (const k of COLOUR_KEYS) {
        const v = patch.colours[k];
        if (v === undefined || v === cur[k]) continue;
        next[k] = v;
        set(COLOUR_COLUMNS[k], v);
        changedFields.push(k);
        values[k] = v;
      }
      // Text on background must stay readable. Checked on the resulting pair whenever either side is in the patch.
      if (
        ('textColor' in patch.colours || 'backgroundColor' in patch.colours) &&
        contrastRatio(next.textColor, next.backgroundColor) < MIN_TEXT_RATIO
      ) {
        throw badRequest('LOW_CONTRAST', 'Text colour needs a contrast ratio of at least 4.5:1 on the background colour');
      }
      for (const k of ['headingFont', 'bodyFont'] as const) {
        const v = patch[k];
        if (v === undefined || v === cur[k]) continue;
        next[k] = v;
        set(k === 'headingFont' ? 'heading_font' : 'body_font', v);
        changedFields.push(k);
        values[k] = v;
      }

      const orphaned: string[] = [];
      for (const [field, purpose, keyField, idField, col] of [
        ['logoAssetId', 'LOGO', 'logoKey', 'logoAssetId', 'logo_key'],
        ['logoDarkAssetId', 'LOGO_DARK', 'logoDarkKey', 'logoDarkAssetId', 'logo_dark_key'],
      ] as const) {
        const id = patch[field];
        if (id === undefined) continue;
        let newKey: string | null = null;
        let newId: string | null = null;
        if (id !== null) {
          if (id === 'invalid') throw new NotFoundError();
          const a = await c.query<{ purpose: string; status: string; output_key: string | null }>(
            `SELECT purpose, status, output_key FROM design_assets WHERE id = $1 AND institution_id = app_institution_id()`,
            [id],
          );
          const row = a.rows[0];
          if (!row) throw new NotFoundError();
          if (row.purpose !== purpose) throw badRequest('ASSET_PURPOSE_MISMATCH', `The asset must have purpose ${purpose}`);
          if (row.status !== 'READY' || !row.output_key) throw new AppError(409, 'ASSET_NOT_READY', 'The asset is not ready');
          newKey = row.output_key;
          newId = id;
        }
        if (newKey === cur[keyField]) continue;
        if (cur[keyField]) orphaned.push(cur[keyField]);
        next[keyField] = newKey;
        next[idField] = newId;
        set(col, newKey);
        changedFields.push(field);
        values[field] = newId;
      }

      if (sets.length === 0) return { view: toThemeView(cur), rerender: false, orphanedKeys: [] };

      if (changedFields.some((f) => (COLOUR_KEYS as readonly string[]).includes(f))) {
        const breaks = await publishedDesignBreaks(c, next);
        if (breaks.length > 0) throw themeBreaksDesign(breaks);
      }

      const u = await c.query<{ updated_at: Date }>(
        `UPDATE institutions SET ${sets.join(', ')}, updated_at = now() WHERE id = app_institution_id() RETURNING updated_at`,
        params,
      );
      next.updatedAt = u.rows[0]!.updated_at;
      await appendAudit(c, {
        institutionId: this.session.institutionId,
        actorId: this.session.userId,
        action: 'theme.updated',
        targetType: 'institution',
        targetId: this.session.institutionId,
        metadata: { fields: changedFields, values },
        ip: this.ipHash,
      });
      // Old logo objects are removed after commit only when no design asset owns them (legacy uploads).
      const stillOwned = orphaned.length
        ? new Set(
            (
              await c.query<{ output_key: string }>(
                `SELECT output_key FROM design_assets WHERE institution_id = app_institution_id() AND output_key = ANY($1::text[])`,
                [orphaned],
              )
            ).rows.map((r) => r.output_key),
          )
        : new Set<string>();
      return { view: toThemeView(next), rerender: true, orphanedKeys: orphaned.filter((k) => !stillOwned.has(k)) };
    });
  }
}

export interface ThemeRoutesOptions {
  db: Db;
  storage: ObjectStorage | undefined;
  limiter: BrandingLimiter;
  rerender: CardRerenderQueue | undefined;
  log: FastifyBaseLogger;
  hashIp?: (ip: string | undefined) => string | undefined;
}

export function registerBrandingTheme(app: FastifyInstance, o: ThemeRoutesOptions): void {
  const ia = { preHandler: app.requireRole('INSTITUTION_ADMIN') };
  const repo = (req: FastifyRequest) => new ThemeRepository(o.db, tenantScope(req), o.hashIp?.(req.ip) ?? null);

  app.get('/institution/theme', ia, async (req, reply) => {
    void reply.header('Cache-Control', 'no-store');
    return repo(req).get();
  });

  app.patch('/institution/theme', ia, async (req, reply) => {
    void reply.header('Cache-Control', 'no-store');
    const scope = tenantScope(req);
    const patch = parseThemePatch(req.body);
    await o.limiter.consume('writes', scope.institutionId);
    const out = await repo(req).update(patch);
    o.log.info({ event: 'theme.updated', actorId: scope.userId, institutionId: scope.institutionId }, 'institution theme updated');
    if (out.rerender) await enqueueRerenderAfterCommit(o.rerender, o.log, { institutionId: scope.institutionId, kind: null, credentialTypeId: null });
    for (const key of out.orphanedKeys) {
      await o.storage?.delete(key).catch(() => {
        o.log.warn({ event: 'theme.logo_cleanup_failed', institutionId: scope.institutionId }, 'old logo object not deleted');
      });
    }
    return out.view;
  });
}
