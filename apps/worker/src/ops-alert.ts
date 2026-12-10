// Handler for ops.alert (T-065, ADR 0047): one plain-text email to OPS_ALERT_EMAIL through the worker's SMTP transport.
// Ids only, never a token, salt, payload or IP. Errors are generic (SMTP errors can echo the recipient).
import type { Transporter } from 'nodemailer';
import { platformAttachments, wrapPlatformHtml } from './mail-layout.js';
import { opsAlertSingletonKey, parseOpsAlertJobData, OPS_ALERT_WINDOW_SECONDS, type OpsAlertJob } from './ops-alert-job.js';

const LABEL: Record<OpsAlertJob['kind'], string> = {
  VERIFICATION_FAILED: 'Verification failed (integrity)',
  CARD_INTEGRITY_FAILURE: 'Card integrity check failed',
  JOB_FAILED: 'Background job failed repeatedly',
};

const escHtml = (s: string): string => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export function renderOpsAlert(job: OpsAlertJob, at: Date): { subject: string; text: string; html: string } {
  const lines = [
    LABEL[job.kind],
    '',
    `kind: ${job.kind}`,
    ...(job.institutionId ? [`institution id: ${job.institutionId}`] : []),
    ...(job.credentialId ? [`credential id: ${job.credentialId}`] : []),
    ...(job.holderId ? [`holder id: ${job.holderId}`] : []),
    ...(job.queue ? [`queue: ${job.queue}`] : []),
    ...(job.jobId ? [`job id: ${job.jobId}`] : []),
    `time: ${at.toISOString()}`,
    '',
    'Look up the ids in the audit log and the server logs. This message holds no tokens or personal data.',
    'At most one such email is sent per credential (or queue) per hour.',
  ];
  const html = wrapPlatformHtml(
    `<p><strong>${escHtml(LABEL[job.kind])}</strong></p>\n` +
      lines.slice(2).map((l) => `<p style="margin:4px 0">${escHtml(l)}</p>`).join('\n'),
    LABEL[job.kind],
  );
  return { subject: `[iGARO ops] ${LABEL[job.kind]}`, text: lines.join('\n'), html };
}

export class OpsAlertSendError extends Error {
  constructor() {
    super('smtp send failed');
    this.name = 'OpsAlertSendError';
  }
}

export interface OpsAlertHandlerDeps {
  transport: Pick<Transporter, 'sendMail'>;
  from: string;
  /** OPS_ALERT_EMAIL. */
  to: string;
  /**
   * True when a job with the same singleton key (other than this one) completed AND actually sent (output.sent) within the last hour. Backed by the
   * pg-boss job table in the worker; injected so unit tests need no database.
   */
  recentlySent: (singletonKey: string, jobId: string, windowSeconds: number) => Promise<boolean>;
  now?: () => Date;
}

export type OpsAlertOutcome = 'sent' | 'skipped_recent';

export function createOpsAlertHandler(deps: OpsAlertHandlerDeps) {
  const now = deps.now ?? (() => new Date());
  return async function handle(data: unknown, jobId: string): Promise<OpsAlertOutcome> {
    const job = parseOpsAlertJobData(data);
    if (await deps.recentlySent(opsAlertSingletonKey(job), jobId, OPS_ALERT_WINDOW_SECONDS)) return 'skipped_recent';
    const mail = renderOpsAlert(job, now());
    try {
      await deps.transport.sendMail({ from: deps.from, to: deps.to, subject: mail.subject, text: mail.text, html: mail.html, attachments: platformAttachments() });
    } catch {
      throw new OpsAlertSendError();
    }
    return 'sent';
  };
}
