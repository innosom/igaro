// Integration for ops.alert (T-065, ADR 0047): real pg-boss and Postgres ($DATABASE_URL, scratch schema) and an
// in-process fake SMTP server. Skipped without DATABASE_URL. Test values only.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { SMTPServer } from 'smtp-server';
import { createTransport } from 'nodemailer';
import { sealAccountMail, ACCOUNT_MAIL_QUEUE } from './account-mail-job.js';
import { connectProducerQueues, type ConnectedProducerQueues } from './card-render-producer.js';
import { createLogger } from './logger.js';
import { OPS_ALERT_QUEUE, opsAlertSingletonKey } from './ops-alert-job.js';
import { startWorker, type WorkerHandle } from './worker.js';

const url = process.env.DATABASE_URL;
const decodeQp = (s: string): string =>
  s.replace(/=\r?\n/g, '').replace(/=([0-9A-F]{2})/g, (_m, h: string) => String.fromCharCode(parseInt(h, 16)));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond: () => boolean | Promise<boolean>, ms = 20000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await cond()) return;
    await sleep(100);
  }
  throw new Error('timed out waiting for condition');
}
const uuid = () => crypto.randomUUID();

describe.skipIf(!url)('ops alert emails via pg-boss (needs Postgres at DATABASE_URL)', () => {
  const schema = `pgboss_t065_${randomBytes(4).toString('hex')}`;
  const key = randomBytes(32);
  const messages: string[] = [];
  const logLines: string[] = [];
  let smtp: SMTPServer;
  let admin: pg.Client;
  let pool: pg.Pool;
  let worker: WorkerHandle;
  let producer: ConnectedProducerQueues;

  const alertMails = () => messages.map(decodeQp).filter((m) => m.includes('[iGARO ops]'));

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: url });
    await admin.connect();
    smtp = new SMTPServer({
      authOptional: true,
      disabledCommands: ['STARTTLS'],
      onData(stream, _session, cb) {
        const chunks: Buffer[] = [];
        stream.on('data', (c: Buffer) => chunks.push(c));
        stream.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          // Account mail (the job we want to fail repeatedly) is refused; everything else is accepted.
          if (decodeQp(body).includes('Reset your iGARO password')) return cb(new Error('451 try later'));
          messages.push(body);
          cb();
        });
      },
    });
    await new Promise<void>((r) => smtp.listen(0, '127.0.0.1', r));
    const smtpPort = (smtp.server.address() as { port: number }).port;
    pool = new pg.Pool({ connectionString: url, max: 2 });
    worker = await startWorker({
      databaseUrl: url as string,
      schema,
      logger: createLogger('debug', { write: (s: string) => void logLines.push(s) }),
      pollingIntervalSeconds: 0.5,
      mail: {
        transport: createTransport({ host: '127.0.0.1', port: smtpPort, secure: false, ignoreTLS: true }),
        from: 'iGARO <no-reply@igaro.test>',
        webBaseUrl: 'https://app.igaro.test',
        key,
      },
      opsAlert: { to: 'ops@example.org', pool },
    });
    producer = await connectProducerQueues({ connectionString: url as string, schema, deliveryKey: key });
  }, 90000);

  afterAll(async () => {
    await producer?.stop();
    await worker?.stop();
    await admin?.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin?.end();
    await new Promise<void>((r) => smtp?.close(() => r()));
  }, 60000);

  it('the producer reports the queue as reachable (readiness)', async () => {
    await expect(producer.ping()).resolves.toBeUndefined();
  });

  it('emails OPS_ALERT_EMAIL with ids only, and a second alert for the same credential in the hour sends nothing', async () => {
    const institutionId = uuid();
    const credentialId = uuid();
    await producer.opsAlert.enqueue({ kind: 'VERIFICATION_FAILED', institutionId, credentialId });
    await waitFor(() => alertMails().some((m) => m.includes(credentialId)));
    const mail = alertMails().find((m) => m.includes(credentialId))!;
    expect(mail).toContain('To: ops@example.org');
    expect(mail).toContain('Subject: [iGARO ops] Verification failed (integrity)');
    expect(mail).toContain(`institution id: ${institutionId}`);

    // Same credential, another kind: throttled at the producer (same singleton key and slot).
    await producer.opsAlert.enqueue({ kind: 'CARD_INTEGRITY_FAILURE', institutionId, credentialId });
    // Bypass the producer throttle (as if the hour slot had rolled over): the worker must still refuse by itself.
    await producer.opsAlert.enqueue({ kind: 'CARD_INTEGRITY_FAILURE', institutionId, credentialId });
    await worker.boss.send(
      OPS_ALERT_QUEUE,
      { kind: 'CARD_INTEGRITY_FAILURE', institutionId, credentialId },
      { singletonKey: opsAlertSingletonKey({ kind: 'CARD_INTEGRITY_FAILURE', credentialId }) },
    );
    await waitFor(async () => {
      const r = await admin.query(`SELECT count(*)::int AS n FROM "${schema}".job WHERE name = $1 AND state IN ('created','retry','active')`, [OPS_ALERT_QUEUE]);
      return r.rows[0].n === 0;
    });
    await sleep(1500);
    expect(alertMails().filter((m) => m.includes(credentialId))).toHaveLength(1);
    expect(logLines.some((l) => l.includes('skipped_recent'))).toBe(true);
  }, 60000);

  it('an ongoing problem alerts again an hour after the last SENT email, even if skipped jobs ran in between', async () => {
    const institutionId = uuid();
    const credentialId = uuid();
    const data = { kind: 'VERIFICATION_FAILED', institutionId, credentialId };
    const key = opsAlertSingletonKey({ kind: 'VERIFICATION_FAILED', credentialId });
    const count = () => alertMails().filter((m) => m.includes(credentialId)).length;
    const idle = async () =>
      waitFor(async () => {
        const r = await admin.query(`SELECT count(*)::int AS n FROM "${schema}".job WHERE name = $1 AND state IN ('created','retry','active')`, [OPS_ALERT_QUEUE]);
        return r.rows[0].n === 0;
      });

    await worker.boss.send(OPS_ALERT_QUEUE, data, { singletonKey: key });
    await waitFor(() => count() === 1);
    await idle();
    // Inside the hour: skipped, and the skipped job must not restart the window.
    await worker.boss.send(OPS_ALERT_QUEUE, data, { singletonKey: key });
    await idle();
    await sleep(1000);
    expect(count()).toBe(1);
    const skipped = await admin.query(`SELECT count(*)::int AS n FROM "${schema}".job WHERE name = $1 AND singleton_key = $2 AND output->>'sent' = 'false'`, [OPS_ALERT_QUEUE, key]);
    expect(skipped.rows[0].n).toBe(1);

    // An hour passes: age the sent job (the skipped one stays fresh).
    await admin.query(
      `UPDATE "${schema}".job SET completed_on = now() - interval '2 hours' WHERE name = $1 AND singleton_key = $2 AND output->>'sent' = 'true'`,
      [OPS_ALERT_QUEUE, key],
    );
    await worker.boss.send(OPS_ALERT_QUEUE, data, { singletonKey: key });
    await waitFor(() => count() === 2);
  }, 60000);

  it('a different credential is not suppressed', async () => {
    const credentialId = uuid();
    await producer.opsAlert.enqueue({ kind: 'CARD_INTEGRITY_FAILURE', institutionId: uuid(), credentialId });
    await waitFor(() => alertMails().some((m) => m.includes(credentialId)));
  }, 30000);

  it('a job that fails on its last attempt raises one JOB_FAILED alert without its token or recipient', async () => {
    const token = randomBytes(24).toString('base64url');
    const data = sealAccountMail({ kind: 'PASSWORD_RESET', to: 'victim@school.test', token, expiresAt: new Date(Date.now() + 3600_000) }, key);
    // retryLimit 0: the first failure is also the last attempt.
    const jobId = await worker.boss.send(ACCOUNT_MAIL_QUEUE, data, { retryLimit: 0 });
    expect(jobId).not.toBeNull();
    await waitFor(() => alertMails().some((m) => m.includes('queue: account.mail')));
    const mail = alertMails().find((m) => m.includes('queue: account.mail'))!;
    expect(mail).toContain('Subject: [iGARO ops] Background job failed repeatedly');
    expect(mail).toContain(`job id: ${jobId}`);
    expect(mail).not.toContain(token);
    expect(mail).not.toContain('victim@school.test');
    for (const l of logLines) {
      expect(l).not.toContain(token);
      expect(l).not.toContain('victim@school.test');
    }
  }, 60000);
});
