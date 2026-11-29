// Rendering and handling of account mail jobs (INVITE, PASSWORD_RESET).
// The job row holds the token and recipient only sealed (ADR 0038); this handler opens them in memory.
// Never log the job, the token, the link or the recipient. Errors thrown from here are stored by
// pg-boss as the job output, so they are generic and carry no payload or SMTP response text.
import type { Transporter } from 'nodemailer';
import {
  openAccountMailJobData,
  type AccountMailJob,
} from './account-mail-job.js';
import { brandAttachments, buttonLink, wrapHtml, type BrandLoader, type MailBrand } from './mail-layout.js';

export interface RenderedMail {
  subject: string;
  text: string;
  html: string;
}

export const escapeHtml = (s: string): string =>
  s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/**
 * The token goes in the URL fragment: browsers never send it to the server, so it stays out of web
 * server logs and Referer headers. The web app (T-0xx) reads it client-side and POSTs it as JSON.
 */
export function buildLink(webBaseUrl: string, job: AccountMailJob): string {
  const path = job.kind === 'INVITE' ? '/invite/accept' : '/password-reset';
  return `${webBaseUrl.replace(/\/+$/, '')}${path}#token=${job.token}`;
}

export function renderAccountMail(job: AccountMailJob, webBaseUrl: string, brand?: MailBrand | null): RenderedMail {
  const link = buildLink(webBaseUrl, job);
  const when = job.expiresAt.toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' UTC');
  if (job.kind === 'INVITE') {
    return {
      subject: 'You have been invited to iGARO',
      text: [
        'You have been invited to administer an institution on iGARO.',
        '',
        'Set your password and activate your account:',
        link,
        '',
        `This link works once and expires at ${when}.`,
        'If you did not expect this invitation, ignore this email.',
      ].join('\n'),
      html: wrapHtml(
        [
          '<p>You have been invited to administer an institution on iGARO.</p>',
          buttonLink(link, 'Set your password and activate your account', brand),
          `<p>This link works once and expires at ${escapeHtml(when)}.</p>`,
          '<p>If you did not expect this invitation, ignore this email.</p>',
        ].join('\n'),
        brand,
        'You have been invited to iGARO',
      ),
    };
  }
  return {
    subject: 'Reset your iGARO password',
    text: [
      'We received a request to reset your iGARO password.',
      '',
      'Choose a new password:',
      link,
      '',
      `This link works once and expires at ${when}.`,
      'If you did not ask for this, ignore this email; your password is unchanged.',
    ].join('\n'),
    html: wrapHtml(
      [
        '<p>We received a request to reset your iGARO password.</p>',
        buttonLink(link, 'Choose a new password', brand),
        `<p>This link works once and expires at ${escapeHtml(when)}.</p>`,
        '<p>If you did not ask for this, ignore this email; your password is unchanged.</p>',
      ].join('\n'),
      brand,
      'Reset your iGARO password',
    ),
  };
}

export type AccountMailOutcome = 'sent' | 'skipped_expired';

export interface AccountMailHandlerDeps {
  transport: Pick<Transporter, 'sendMail'>;
  from: string;
  webBaseUrl: string;
  /** DELIVERY_PAYLOAD_KEY: opens the sealed {to, token} in the job (ADR 0038). */
  key: Buffer;
  /** Loads the institution's name, colours and inline logo for INVITE mail. Omitted = iGARO default look. */
  brand?: BrandLoader;
  now?: () => Date;
}

/** Thrown when SMTP fails: retryable, and deliberately message-free (SMTP errors can echo the recipient). */
export class MailSendError extends Error {
  constructor() {
    super('smtp send failed');
    this.name = 'MailSendError';
  }
}

export function createAccountMailHandler(deps: AccountMailHandlerDeps) {
  const now = deps.now ?? (() => new Date());
  return async function handle(data: unknown): Promise<AccountMailOutcome> {
    const job = openAccountMailJobData(data, deps.key);
    // An expired token is useless; sending it would only confuse the recipient.
    if (job.expiresAt.getTime() <= now().getTime()) return 'skipped_expired';
    const brand = job.kind === 'INVITE' && deps.brand ? await deps.brand(job.institutionId).catch(() => null) : null;
    const mail = renderAccountMail(job, deps.webBaseUrl, brand);
    try {
      await deps.transport.sendMail({
        from: deps.from,
        to: job.to,
        subject: mail.subject,
        text: mail.text,
        html: mail.html,
        attachments: brandAttachments(brand),
      });
    } catch {
      throw new MailSendError();
    }
    return 'sent';
  };
}
