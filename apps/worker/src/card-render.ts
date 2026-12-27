// card.render (T-039, ADR 0028; published designs T-077, ADR 0052). Reads one credential inside one tenant's RLS
// scope, builds the card from the SIGNED payload (name, id number, dates, attributes) plus the institution's theme,
// draws it with the PUBLISHED design of the credential's type or kind (else the built-in default), accepts the holder
// photo only if SHA-256(stored bytes) equals payload.holder.photoSha256, renders PNG and PDF with headless Chrome and
// writes both to private storage under institutions/<institution>/credentials/<credential>/.
//
// The worker never signs and never touches key material: the credential columns it can read exclude the
// signature, hash and holder token hash (migration 20261127000000). Logs carry ids and outcomes only.
import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { Logger } from 'pino';
import type { Browser } from 'puppeteer-core';
import { CANVAS_SIZES_MM, DEFAULT_BUILT_IN, type Canvas } from '@igaro/card-design';
import { launchLockedChrome, type ChromeOptions } from './chrome.js';
import { fitPdfMediaBox } from './pdf-box.js';
import { cardStorageKeys, parseCardRenderJobData, type CardRenderJob } from './card-render-job.js';
import type { WorkerObjectStorage } from './card-storage.js';
import { CSS_PX_PER_MM, PAGE_GAP_MM, PNG_SCALE, printSpec, sniffImage, type CardImage, type CardKind } from './card-template.js';
import { FIT_SCRIPT } from './card-design-html.js';
import { composeCardHtml } from './card-compose.js';
import { createFontLoader, type FontLoader } from './card-fonts.js';
import { loadAssetPng, loadLogo, resolveDesign, themeFromRow, type DesignSource } from './card-design-load.js';

const PHOTO_MAX_BYTES = 10 * 1024 * 1024;

export interface RenderRequest {
  html: string;
  canvas: Canvas;
  /** Print bleed in mm; applies to the PDF of a CR80 canvas only (the PNG is never bled). */
  bleedMm: number;
  /** A second page (the back side) is drawn and returned as `backPng` (and as page 2 of the PDF). */
  hasBack: boolean;
  /** Skip the PDF (previews). */
  pdf: boolean;
}

export interface RenderedCard {
  /** Front side at 300 dpi. */
  png: Buffer;
  backPng: Buffer | null;
  /** Print PDF: one page per side, page = trim + bleed. Null when not requested. */
  pdf: Buffer | null;
  /** Requests the page tried to make that were aborted (anything that is not a data: URL). */
  blockedRequests: number;
  /** Text boxes that were shrunk, and that were truncated with an ellipsis at their smallest size. */
  fit: { shrunk: number; truncated: number };
}

export interface CardRenderer {
  render(req: RenderRequest): Promise<RenderedCard>;
}

export type { ChromeOptions };

/** One short-lived browser per job: no state is shared between credentials or tenants. */
export class ChromeCardRenderer implements CardRenderer {
  constructor(private readonly opts: ChromeOptions) {}

  async render(req: RenderRequest): Promise<RenderedCard> {
    const timeout = this.opts.timeoutMs ?? 30_000;
    const trim = CANVAS_SIZES_MM[req.canvas];
    const spec = printSpec(req.canvas, req.bleedMm);
    const wPx = trim.width * CSS_PX_PER_MM;
    const hPx = trim.height * CSS_PX_PER_MM;
    let browser: Browser | undefined;
    try {
      browser = await launchLockedChrome(this.opts, timeout);
      const page = await browser.newPage();
      page.setDefaultTimeout(timeout);
      await page.setJavaScriptEnabled(false);
      // Page JavaScript is DISABLED (Emulation.setScriptExecutionDisabled), on top of the document CSP (script-src 'none'):
      // no <script>, inline handler or javascript: URL in a document can run. The text fitter is not a page script; it is
      // a constant string evaluated through the DevTools protocol (Runtime.evaluate), which is not subject to that switch.
      // Device scale 1; the 300 dpi comes from the screenshot clip scale, which keeps the output at exactly
      // round(trim_mm / 25.4 * 300) pixels (a device scale factor would round the clip up to whole CSS px).
      await page.setViewport({ width: Math.ceil(wPx), height: Math.ceil(hPx), deviceScaleFactor: 1 });
      let blocked = 0;
      await page.setRequestInterception(true);
      page.on('request', (r) => {
        const u = r.url();
        if (u.startsWith('data:') || u === 'about:blank') void r.continue();
        else {
          blocked += 1;
          void r.abort('blockedbyclient');
        }
      });
      await page.setContent(req.html, { waitUntil: 'load', timeout });
      // Straight through the DevTools protocol: puppeteer rounds a clip to whole CSS px, which would make the output
      // up to 2 px off the 300 dpi trim size (1011 x 638 for a CR80 card).
      const cdp = await page.createCDPSession();
      const ev = await cdp.send('Runtime.evaluate', { expression: FIT_SCRIPT, awaitPromise: true, returnByValue: true });
      const fitValue = ev.result.value as { shrunk?: unknown; truncated?: unknown } | undefined;
      if (ev.exceptionDetails || !fitValue || typeof fitValue.shrunk !== 'number' || typeof fitValue.truncated !== 'number') {
        throw new Error('card text fit did not run');
      }
      const fit = { shrunk: fitValue.shrunk, truncated: fitValue.truncated };
      const shot = async (side: 0 | 1): Promise<Buffer> => {
        const r = await cdp.send('Page.captureScreenshot', {
          format: 'png',
          captureBeyondViewport: true,
          clip: { x: 0, y: side * (trim.height + PAGE_GAP_MM) * CSS_PX_PER_MM, width: wPx, height: hPx, scale: PNG_SCALE },
        });
        return Buffer.from(r.data, 'base64');
      };
      const png = await shot(0);
      const backPng = req.hasBack ? await shot(1) : null;
      let pdf: Buffer | null = null;
      if (req.pdf) {
        const rawPdf = Buffer.from(
          await page.pdf({
            width: `${spec.widthMm}mm`,
            height: `${spec.heightMm}mm`,
            scale: 1,
            printBackground: true,
            margin: { top: 0, right: 0, bottom: 0, left: 0 },
          }),
        );
        // Chrome rounds the paper size up to whole pixels; make every page exactly the print size.
        pdf = fitPdfMediaBox(rawPdf, spec.widthMm, spec.heightMm);
      }
      return { png, backPng, pdf, blockedRequests: blocked, fit };
    } finally {
      await browser?.close().catch(() => undefined);
    }
  }
}

export interface CardRenderDeps {
  pool: Pool;
  storage: WorkerObjectStorage;
  renderer: CardRenderer;
  /** Public base URL of the verification site, no trailing slash (VERIFY_BASE_URL). */
  verifyBaseUrl: string;
  /** Print bleed for ID card PDFs in mm (config CARD_BLEED_MM, default 0). */
  bleedMm?: number;
  /** Bundled fonts (default: packages/card-design/fonts, or CARD_FONT_DIR). */
  fonts?: FontLoader;
  logger: Logger;
  /** Tests connect as the owner and switch with SET LOCAL ROLE. Production connects as igaro_worker. */
  assumeRole?: string;
}

/** Font loader that reports a missing bundle file once per file (fixed text, no path). */
export function defaultFonts(logger: Logger, dir?: string): FontLoader {
  return createFontLoader({ ...(dir ? { dir } : {}), onMissing: (file) => logger.warn({ file }, 'bundled font file missing, host fonts used') });
}

export type CardRenderOutcome = 'rendered' | 'skipped_not_active' | 'skipped_erased';

export class CardRenderNotFoundError extends Error {
  constructor() {
    super('credential not found for card render');
    this.name = 'CardRenderNotFoundError';
  }
}

interface Row {
  credential_number: string;
  status: string;
  /** Holder erasure (ADR 0069): either one set means no card is drawn and none may be stored. */
  credential_erased_at?: Date | null;
  holder_erased_at?: Date | null;
  payload: unknown;
  verification_token: string;
  type_id?: string | null;
  type_name: string;
  attribute_schema: unknown;
  kind: CardKind;
  photo_key: string | null;
  inst_name: string;
  logo_key: string | null;
  logo_dark_key?: string | null;
  primary_color: string;
  secondary_color: string;
  accent_color?: string | null;
  text_color?: string | null;
  background_color?: string | null;
  heading_font?: string | null;
  body_font?: string | null;
  card_title: string | null;
}

/** One transaction in one tenant's RLS scope (also used by design.asset.process). */
export async function inTenantScope<T>(deps: { pool: Pool; assumeRole?: string | undefined }, institutionId: string, fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const c = await deps.pool.connect();
  try {
    await c.query('BEGIN');
    if (deps.assumeRole) {
      if (!/^[a-z_][a-z0-9_]*$/.test(deps.assumeRole)) throw new Error('invalid role name');
      await c.query(`SET LOCAL ROLE ${deps.assumeRole}`);
    }
    // Tenancy comes from the job's institution_id; RLS then hides every other tenant's rows.
    await c.query(`SELECT set_config('app.institution_id', $1, true)`, [institutionId]);
    const out = await fn(c);
    await c.query('COMMIT');
    return out;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    c.release();
  }
}

const isErased = (r: { credential_erased_at?: Date | null; holder_erased_at?: Date | null }): boolean =>
  (r.credential_erased_at ?? null) !== null || (r.holder_erased_at ?? null) !== null;

/** True when the credential or its holder is erased now (fresh read, own transaction). A missing row counts as erased. */
async function erasedSince(deps: CardRenderDeps, job: CardRenderJob): Promise<boolean> {
  return inTenantScope(deps, job.institutionId, async (c) => {
    const r = await c.query<{ credential_erased_at: Date | null; holder_erased_at: Date | null }>(
      `SELECT c.erased_at AS credential_erased_at, h.erased_at AS holder_erased_at
         FROM credentials c JOIN credential_holders h ON h.institution_id = c.institution_id AND h.id = c.holder_id
        WHERE c.id = $1 AND c.institution_id = $2`,
      [job.credentialId, job.institutionId],
    );
    return !r.rows[0] || isErased(r.rows[0]);
  });
}

const SHA256_HEX =/^[0-9a-f]{64}$/;
const isStr = (v: unknown): v is string => typeof v === 'string';

interface SignedView {
  holderName: string;
  idNumber: string | null;
  photoSha256: string;
  credentialNumber: string;
  issuedAt: string | null;
  expiresAt: string | null;
  attributes: Record<string, string>;
}

/** Read display fields from the signed payload. Structural checks only; the signature is the API's business. */
export function readSignedView(payload: unknown, job: CardRenderJob): SignedView {
  const p = payload as Record<string, unknown> | null;
  const h = (p?.holder ?? null) as Record<string, unknown> | null;
  if (
    !p || typeof p !== 'object' || !h || typeof h !== 'object' ||
    p.credentialId !== job.credentialId || p.institutionId !== job.institutionId ||
    !isStr(h.fullName) || !isStr(p.credentialNumber) || !isStr(h.photoSha256)
  ) {
    throw new CardRenderNotFoundError();
  }
  const attributes: Record<string, string> = {};
  if (p.attributes && typeof p.attributes === 'object') {
    for (const [k, v] of Object.entries(p.attributes as Record<string, unknown>)) if (isStr(v)) attributes[k] = v;
  }
  return {
    holderName: h.fullName,
    idNumber: isStr(h.externalId) ? h.externalId : null,
    photoSha256: h.photoSha256.toLowerCase(),
    credentialNumber: p.credentialNumber,
    issuedAt: isStr(p.issuedAt) ? p.issuedAt : null,
    expiresAt: isStr(p.expiresAt) ? p.expiresAt : null,
    attributes,
  };
}

/** key -> label from the credential type's attribute definitions (display only; not part of the signed payload). */
export function attributeLabelMap(schema: unknown): Record<string, string> {
  const out = new Map<string, string>();
  if (Array.isArray(schema)) {
    for (const a of schema.slice(0, 100)) {
      const d = a as { key?: unknown; label?: unknown } | null;
      if (d && typeof d.key === 'string' && typeof d.label === 'string' && d.label.trim()) out.set(d.key, d.label.slice(0, 200));
    }
  }
  return Object.fromEntries(out);
}

/** Accept the stored photo only if its bytes hash to the value the institution signed. */
export function photoIfHashMatches(bytes: Buffer | null, expectedSha256: string): CardImage | null {
  if (!bytes || !SHA256_HEX.test(expectedSha256)) return null;
  if (createHash('sha256').update(bytes).digest('hex') !== expectedSha256) return null;
  const mime = sniffImage(bytes);
  return mime ? { mime, bytes } : null;
}

export function logoIfImage(bytes: Buffer | null): CardImage | null {
  if (!bytes) return null;
  const mime = sniffImage(bytes);
  return mime ? { mime, bytes } : null;
}

export async function runCardRender(deps: CardRenderDeps, data: unknown): Promise<CardRenderOutcome> {
  const job = parseCardRenderJobData(data);
  const { logger } = deps;

  // One transaction: the credential, the institution theme and the design that is PUBLISHED right now (renders always
  // use the design published at render time, not at issue time - ADR 0052 (c)).
  const loaded = await inTenantScope(deps, job.institutionId, async (c) => {
    const r = await c.query<Row>(
      `SELECT c.credential_number, c.status, c.erased_at AS credential_erased_at, h.erased_at AS holder_erased_at,
              c.payload, c.verification_token, c.type_id,
              t.name AS type_name, t.kind, t.attribute_schema, h.photo_key,
              i.name AS inst_name, i.logo_key, i.logo_dark_key, i.primary_color, i.secondary_color, i.accent_color,
              i.text_color, i.background_color, i.heading_font, i.body_font, i.card_title
         FROM credentials c
         JOIN credential_holders h ON h.institution_id = c.institution_id AND h.id = c.holder_id
         JOIN credential_types t ON t.institution_id = c.institution_id AND t.id = c.type_id
         JOIN institutions i ON i.id = c.institution_id
        WHERE c.id = $1 AND c.institution_id = $2`,
      [job.credentialId, job.institutionId],
    );
    const found = r.rows[0];
    if (!found || found.status !== 'ACTIVE' || isErased(found)) return { row: found, design: undefined };
    return { row: found, design: await resolveDesign(c, job.institutionId, found.kind, found.type_id ?? null, logger) };
  });
  const row = loaded.row;
  if (!row) throw new CardRenderNotFoundError();
  // ADR 0069 D8: an erased credential or holder gets no card (its payload is a tombstone and the photo is gone).
  if (isErased(row)) {
    logger.info({ institutionId: job.institutionId, credentialId: job.credentialId }, 'card render skipped: erased');
    return 'skipped_erased';
  }
  if (row.status !== 'ACTIVE' || !loaded.design) {
    logger.info({ institutionId: job.institutionId, credentialId: job.credentialId, status: row.status }, 'card render skipped');
    return 'skipped_not_active';
  }
  const design = loaded.design;

  const view = readSignedView(row.payload, job);
  const photoBytes = row.photo_key ? await deps.storage.get(row.photo_key, PHOTO_MAX_BYTES) : null;
  const photo = photoIfHashMatches(photoBytes, view.photoSha256);
  if (!photo) {
    // Old credential whose holder photo was replaced, missing object or tampering: render without a photo.
    logger.warn({ institutionId: job.institutionId, credentialId: job.credentialId, photo: 'omitted' }, 'card photo omitted');
  }
  const [logo, logoDark, frontBg, backBg] = await Promise.all([
    loadLogo(deps.storage, job.institutionId, row.logo_key, 'logo'),
    loadLogo(deps.storage, job.institutionId, row.logo_dark_key ?? null, 'logo-dark'),
    loadAssetPng(deps.storage, design.frontBgKey),
    loadAssetPng(deps.storage, design.backBgKey),
  ]);

  const composed = composeCardHtml({
    template: design.template,
    builtInId: design.source === 'builtin' ? DEFAULT_BUILT_IN[row.kind] : null,
    theme: themeFromRow(row),
    data: {
      institutionName: row.inst_name,
      cardTitle: row.card_title,
      typeName: row.type_name,
      holderName: view.holderName,
      idNumber: view.idNumber,
      credentialNumber: view.credentialNumber,
      issuedAt: view.issuedAt,
      expiresAt: view.expiresAt,
      attributes: view.attributes,
      attributeLabels: attributeLabelMap(row.attribute_schema),
    },
    verifyUrl: `${deps.verifyBaseUrl.replace(/\/+$/, '')}/v/${row.verification_token}`,
    images: { logo, logoDark, photo, frontBg, backBg },
    bleedMm: deps.bleedMm ?? 0,
    fonts: deps.fonts ?? defaultFonts(logger),
  });
  // PNG (front) and PDF (every side) come from the same document in one browser run, so they cannot drift apart.
  const rendered = await deps.renderer.render({
    html: composed.html,
    canvas: design.template.canvas,
    bleedMm: deps.bleedMm ?? 0,
    hasBack: design.template.back !== null,
    pdf: true,
  });

  if (!rendered.pdf) throw new Error('renderer returned no PDF');
  const keys = cardStorageKeys(job.institutionId, job.credentialId);
  await deps.storage.put(keys.png, rendered.png, 'image/png');
  await deps.storage.put(keys.pdf, rendered.pdf, 'application/pdf');
  // Re-check after the upload (ADR 0069 D8): an erasure that committed while Chrome was drawing has already run (or
  // queued) its cleanup, which may have listed the prefix before these two writes. Delete what was just written.
  if (await erasedSince(deps, job)) {
    await deps.storage.delete(keys.png);
    await deps.storage.delete(keys.pdf);
    logger.info({ institutionId: job.institutionId, credentialId: job.credentialId }, 'card render discarded: erased meanwhile');
    return 'skipped_erased';
  }
  const src: DesignSource = design.source;
  logger.info(
    {
      institutionId: job.institutionId,
      credentialId: job.credentialId,
      photo: photo ? 'used' : 'omitted',
      design: src,
      designId: design.designId,
      blockedRequests: rendered.blockedRequests,
      shrunk: rendered.fit.shrunk,
      truncated: rendered.fit.truncated,
    },
    'card rendered',
  );
  return 'rendered';
}
