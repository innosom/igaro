// Shared branded layout for outgoing mail (T-066). Clean HTML with inline styles only.
// No remote images, no tracking pixels, no external CSS or fonts: the logo travels inside the message as a
// CID attachment. Everything interpolated is escaped. The only link in a mail is the one the caller passes in.
import type { Pool, PoolClient } from 'pg';
import { contrastText, esc, safeColor, sniffImage, type CardImage } from './card-template.js';
import type { WorkerObjectStorage } from './card-storage.js';
import { IGARO_LOGO_PNG_BASE64 } from './igaro-logo-png.js';

export const DEFAULT_PRIMARY = '#1d4ed8';
export const DEFAULT_SECONDARY = '#0f172a';
export const LOGO_CID = 'institution-logo@igaro.invalid';
/** iGARO brand v1.0 colours (docs/brand/v1.0/README.md). Ink text on Amber, never white. */
export const BRAND_AMBER = '#F5A524';
export const BRAND_INK = '#17181C';
export const BRAND_PAPER = '#F6F3EC';
export const BRAND_STONE = '#6B6862';
/** Inter where installed, otherwise Arial: what mail clients reliably have. */
const FONT_STACK = 'Inter,Arial,Helvetica,sans-serif';
export const IGARO_LOGO_CID = 'igaro-logo@igaro.invalid';
const LOGO_MAX_BYTES = 512 * 1024;

export interface MailBrand {
  name: string;
  primaryColor: string;
  secondaryColor: string;
  /** PNG or JPEG only: other types are not safely renderable in mail clients. */
  logo: CardImage | null;
}

export const DEFAULT_BRAND: MailBrand = {
  name: 'iGARO',
  primaryColor: DEFAULT_PRIMARY,
  secondaryColor: DEFAULT_SECONDARY,
  logo: null,
};

/** Remove control, bidi and zero-width characters (names reach headers and HTML). */
const cp = (n: number): string => String.fromCodePoint(n);
const UNSAFE = new RegExp(
  '[' + cp(0) + '-' + cp(0x1f) + cp(0x7f) + '-' + cp(0x9f) + cp(0x200b) + '-' + cp(0x200f) +
    cp(0x202a) + '-' + cp(0x202e) + cp(0x2066) + '-' + cp(0x2069) + cp(0xfeff) + ']',
  'g',
);
export const cleanText = (s: string): string => s.replace(UNSAFE, ' ').trim();

export function normaliseBrand(b: Partial<MailBrand> | null | undefined): MailBrand {
  if (!b) return DEFAULT_BRAND;
  const logo = b.logo && (b.logo.mime === 'image/png' || b.logo.mime === 'image/jpeg') ? b.logo : null;
  return {
    name: cleanText(b.name ?? '').slice(0, 120) || DEFAULT_BRAND.name,
    primaryColor: safeColor(b.primaryColor, DEFAULT_PRIMARY),
    secondaryColor: safeColor(b.secondaryColor, DEFAULT_SECONDARY),
    logo,
  };
}

/** A zero-width space after each dot stops mail clients turning a name like "a.example" into a clickable link. */
const noAutoLink = (escaped: string): string => escaped.replace(/\./g, '.&#8203;');

const igaroLockup = (height: number): string =>
  `<img src="cid:${IGARO_LOGO_CID}" alt="iGARO" height="${height}" style="height:${height}px;width:auto;vertical-align:middle;margin-top:8px;border:0">`;

/** Frame for iGARO's own mail (invite, reset, ops alert): full-colour lockup, Ink on Paper. No institution branding. */
export function wrapPlatformHtml(bodyHtml: string, preheader = ''): string {
  return [
    '<!DOCTYPE html>',
    '<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">',
    '<title>iGARO</title></head>',
    `<body style="margin:0;padding:0;background:${BRAND_PAPER};font-family:${FONT_STACK};color:${BRAND_INK}">`,
    preheader ? `<div style="display:none;max-height:0;overflow:hidden">${esc(preheader)}</div>` : '',
    '<div style="max-width:560px;margin:0 auto;padding:24px 12px">',
    `<div style="padding:8px 20px 16px">${igaroLockup(40)}</div>`,
    `<div style="background:#ffffff;color:${BRAND_INK};padding:24px 20px;border:1px solid #e4e0d6;border-radius:8px;font-size:15px;line-height:1.5">${bodyHtml}</div>`,
    `<div style="padding:12px 20px;font-size:12px;color:${BRAND_STONE}">iGARO: verifiable digital credentials.</div>`,
    '</div></body></html>',
  ].join('\n');
}

/** Amber button with an Ink label (white on amber fails contrast). `href` is the single trusted link; escaped here. */
export function platformButton(href: string, label: string): string {
  return `<p style="margin:20px 0"><a href="${esc(href)}" style="display:inline-block;background:${BRAND_AMBER};color:${BRAND_INK};padding:12px 20px;border-radius:6px;text-decoration:none;font-weight:bold">${esc(label)}</a></p>`;
}

/** Wrap already-escaped body HTML in the institution-branded frame (small iGARO lockup in the footer). */
export function wrapHtml(bodyHtml: string, brandIn: MailBrand | null | undefined, preheader = ''): string {
  const normal = normaliseBrand(brandIn);
  const brand = normal;
  const fg = contrastText(brand.primaryColor);
  const logo = brand.logo
    ? `<img src="cid:${LOGO_CID}" alt="" height="40" style="height:40px;max-width:160px;vertical-align:middle;margin-right:12px">`
    : '';
  return [
    '<!DOCTYPE html>',
    '<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${noAutoLink(esc(brand.name))}</title></head>`,
    '<body style="margin:0;padding:0;background:#f4f4f5;font-family:Arial,Helvetica,sans-serif;color:#18181b">',
    preheader ? `<div style="display:none;max-height:0;overflow:hidden">${esc(preheader)}</div>` : '',
    '<div style="max-width:560px;margin:0 auto;padding:24px 12px">',
    `<div style="background:${brand.primaryColor};color:${fg};padding:16px 20px;border-radius:8px 8px 0 0;font-size:18px;font-weight:bold">${logo}<span style="vertical-align:middle">${noAutoLink(esc(brand.name))}</span></div>`,
    `<div style="background:#ffffff;padding:24px 20px;border:1px solid #e4e4e7;border-top:0;font-size:15px;line-height:1.5">${bodyHtml}</div>`,
    `<div style="padding:12px 20px;font-size:12px;color:#52525b;border-top:3px solid ${brand.secondaryColor}">Sent by ${noAutoLink(esc(brand.name))} using iGARO.<br>${igaroLockup(24)}</div>`,
    '</div></body></html>',
  ].join('\n');
}

/** A button-style link. `href` must already be the single trusted link; it is escaped here. */
export function buttonLink(href: string, label: string, brandIn: MailBrand | null | undefined): string {
  const brand = normaliseBrand(brandIn);
  return `<p style="margin:20px 0"><a href="${esc(href)}" style="display:inline-block;background:${brand.primaryColor};color:${contrastText(brand.primaryColor)};padding:12px 20px;border-radius:6px;text-decoration:none;font-weight:bold">${esc(label)}</a></p>`;
}

export interface InlineAttachment {
  filename: string;
  content: Buffer;
  contentType: string;
  cid: string;
  contentDisposition: 'inline';
}

/** Nodemailer attachments for iGARO's own mail: the lockup only. */
export function platformAttachments(): InlineAttachment[] {
  return [
    {
      filename: 'igaro.png',
      content: Buffer.from(IGARO_LOGO_PNG_BASE64, 'base64'),
      contentType: 'image/png',
      cid: IGARO_LOGO_CID,
      contentDisposition: 'inline',
    },
  ];
}

/** Institution-branded mail: the institution logo (if any) plus the iGARO lockup used in the footer. */
export function brandAttachments(brandIn: MailBrand | null | undefined): InlineAttachment[] {
  const brand = normaliseBrand(brandIn);
  if (!brand.logo) return platformAttachments();
  return [
    ...platformAttachments(),
    {
      filename: brand.logo.mime === 'image/png' ? 'logo.png' : 'logo.jpg',
      content: brand.logo.bytes,
      contentType: brand.logo.mime,
      cid: LOGO_CID,
      contentDisposition: 'inline',
    },
  ];
}

export type BrandLoader = (institutionId: string) => Promise<MailBrand>;

interface BrandRow {
  name: string;
  logo_key: string | null;
  primary_color: string;
  secondary_color: string;
}

/**
 * Reads the institution's name, colours and logo inside its tenant scope (RLS). Any failure to read the logo
 * degrades to a mail without it; a mail is never held back because branding is unavailable.
 */
export function createBrandLoader(deps: { pool: Pool; storage: WorkerObjectStorage | null; assumeRole?: string }): BrandLoader {
  return async (institutionId) => {
    let row: BrandRow | undefined;
    const c: PoolClient = await deps.pool.connect();
    try {
      await c.query('BEGIN');
      if (deps.assumeRole) {
        if (!/^[a-z_][a-z0-9_]*$/.test(deps.assumeRole)) throw new Error('invalid role name');
        await c.query(`SET LOCAL ROLE ${deps.assumeRole}`);
      }
      await c.query(`SELECT set_config('app.institution_id', $1, true)`, [institutionId]);
      const r = await c.query<BrandRow>(
        'SELECT name, logo_key, primary_color, secondary_color FROM institutions WHERE id = $1',
        [institutionId],
      );
      row = r.rows[0];
      await c.query('COMMIT');
    } catch {
      await c.query('ROLLBACK').catch(() => undefined);
      return DEFAULT_BRAND;
    } finally {
      c.release();
    }
    if (!row) return DEFAULT_BRAND;
    let logo: CardImage | null = null;
    const prefix = `institutions/${institutionId}/logo/`;
    if (
      row.logo_key &&
      deps.storage &&
      row.logo_key.startsWith(prefix) &&
      /^[A-Za-z0-9._-]+$/.test(row.logo_key.slice(prefix.length)) &&
      !row.logo_key.includes('..')
    ) {
      try {
        const bytes = await deps.storage.get(row.logo_key, LOGO_MAX_BYTES);
        const mime = bytes ? sniffImage(bytes) : null;
        if (bytes && mime) logo = { mime, bytes };
      } catch {
        logo = null;
      }
    }
    return normaliseBrand({ name: row.name, primaryColor: row.primary_color, secondaryColor: row.secondary_color, logo });
  };
}
