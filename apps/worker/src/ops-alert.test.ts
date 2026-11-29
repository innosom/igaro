// Unit tests for ops alerts (T-065, ADR 0047). No database or SMTP server needed.
import { describe, expect, it } from 'vitest';
import {
  enqueueOpsAlert,
  InvalidOpsAlertJobError,
  OPS_ALERT_QUEUE,
  OPS_ALERT_QUEUE_OPTIONS,
  opsAlertSingletonKey,
  parseOpsAlertJobData,
} from './ops-alert-job.js';
import { createOpsAlertHandler, OpsAlertSendError, renderOpsAlert } from './ops-alert.js';
import { PGBOSS_QUEUES } from './pgboss-setup.js';
import { loadWorkerConfig, parseOpsAlertEmail } from './config.js';

const INST = '11111111-1111-4111-8111-111111111111';
const CRED = '22222222-2222-4222-8222-222222222222';
const JOB = '33333333-3333-4333-8333-333333333333';

describe('ops.alert job contract', () => {
  it('is provisioned with the other queues (external schema mode needs it created by the owner)', () => {
    expect(PGBOSS_QUEUES.map((q) => q.name)).toContain(OPS_ALERT_QUEUE);
    // Completed jobs must outlive the one-hour dedupe window.
    expect(OPS_ALERT_QUEUE_OPTIONS.deleteAfterSeconds).toBeGreaterThan(3600);
  });

  it('keeps only allow-listed ids and drops everything else', () => {
    const job = parseOpsAlertJobData({ kind: 'VERIFICATION_FAILED', institutionId: INST, credentialId: CRED, token: 'TOKEN', salt: 'x', payload: { a: 1 }, ip: '203.0.113.1' });
    expect(job).toEqual({ kind: 'VERIFICATION_FAILED', institutionId: INST, credentialId: CRED });
  });

  it('rejects unknown kinds, non-UUID ids (a token cannot ride in an id field) and empty alerts', () => {
    const bad: unknown[] = [
      null,
      'x',
      { kind: 'OTHER', credentialId: CRED },
      { kind: 'JOB_FAILED' },
      { kind: 'VERIFICATION_FAILED', credentialId: 'AbCdEfGhIjKlMnOpQrStUv' },
      { kind: 'JOB_FAILED', queue: 'card.render\nBcc: x@y' },
      { kind: 'JOB_FAILED', queue: 'card.render', jobId: 'not-a-uuid' },
    ];
    for (const b of bad) expect(() => parseOpsAlertJobData(b)).toThrow(InvalidOpsAlertJobError);
  });

  it('dedupes per credential whatever the kind, else per queue', () => {
    const a = opsAlertSingletonKey({ kind: 'VERIFICATION_FAILED', institutionId: INST, credentialId: CRED });
    const b = opsAlertSingletonKey({ kind: 'CARD_INTEGRITY_FAILURE', institutionId: INST, credentialId: CRED });
    expect(a).toBe(b);
    expect(a).toContain(CRED);
    expect(opsAlertSingletonKey({ kind: 'JOB_FAILED', queue: 'card.render' })).toBe('ops.alert:queue:card.render');
    // A job failure for a credential does not share a window with its integrity alerts.
    expect(opsAlertSingletonKey({ kind: 'JOB_FAILED', queue: 'card.render', credentialId: CRED })).not.toBe(a);
  });

  it('enqueues with a singleton key and a one hour throttle; a throttled send is not an error', async () => {
    const calls: { name: string; data: object; options: Record<string, unknown> }[] = [];
    let next: string | null = 'id-1';
    const boss = { send: async (name: string, data: object, options: Record<string, unknown>) => (calls.push({ name, data, options }), next) };
    expect(await enqueueOpsAlert(boss, { kind: 'VERIFICATION_FAILED', institutionId: INST, credentialId: CRED })).toBe(true);
    next = null;
    expect(await enqueueOpsAlert(boss, { kind: 'CARD_INTEGRITY_FAILURE', institutionId: INST, credentialId: CRED })).toBe(false);
    expect(calls[0]).toMatchObject({ name: OPS_ALERT_QUEUE, options: { singletonKey: `ops.alert:credential:${CRED}`, singletonSeconds: 3600 } });
    expect(calls[1]!.options.singletonKey).toBe(calls[0]!.options.singletonKey);
    expect(calls[0]!.data).toEqual({ kind: 'VERIFICATION_FAILED', institutionId: INST, credentialId: CRED });
  });

  it('refuses to enqueue anything with extra fields smuggled in', async () => {
    const sent: object[] = [];
    const boss = { send: async (_n: string, d: object) => (sent.push(d), 'id') };
    await enqueueOpsAlert(boss, { kind: 'JOB_FAILED', queue: 'card.render', credentialId: CRED, token: 'SECRET' } as never);
    expect(JSON.stringify(sent)).not.toContain('SECRET');
  });
});

describe('ops alert email', () => {
  const at = new Date('2026-11-29T10:00:00Z');

  it('lists ids and the time, and no secrets or personal data', () => {
    const m = renderOpsAlert({ kind: 'VERIFICATION_FAILED', institutionId: INST, credentialId: CRED }, at);
    expect(m.subject).toBe('[iGARO ops] Verification failed (integrity)');
    expect(m.text).toContain(`credential id: ${CRED}`);
    expect(m.text).toContain(`institution id: ${INST}`);
    expect(m.text).toContain('2026-11-29T10:00:00.000Z');
    const j = renderOpsAlert({ kind: 'JOB_FAILED', queue: 'card.render', jobId: JOB }, at);
    expect(j.text).toContain('queue: card.render');
    expect(j.text).toContain(`job id: ${JOB}`);
  });

  function setup(opts: { recent?: boolean; failSend?: boolean } = {}) {
    const sent: { from: string; to: string; subject: string; text: string }[] = [];
    const asked: string[] = [];
    const handle = createOpsAlertHandler({
      transport: {
        sendMail: (async (m: never) => {
          if (opts.failSend) throw new Error('550 rejected <ops@example.org> password=hunter2');
          sent.push(m);
          return {};
        }) as never,
      },
      from: 'iGARO <no-reply@igaro.test>',
      to: 'ops@example.org',
      recentlySent: async (key) => (asked.push(key), opts.recent === true),
      now: () => at,
    });
    return { handle, sent, asked };
  }

  it('sends to OPS_ALERT_EMAIL', async () => {
    const { handle, sent, asked } = setup();
    expect(await handle({ kind: 'CARD_INTEGRITY_FAILURE', institutionId: INST, credentialId: CRED, token: 'LEAK' }, JOB)).toBe('sent');
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: 'ops@example.org', from: 'iGARO <no-reply@igaro.test>' });
    expect(sent[0]!.text).not.toContain('LEAK');
    expect(asked).toEqual([`ops.alert:credential:${CRED}`]);
  });

  it('sends nothing when the same credential was alerted within the hour', async () => {
    const { handle, sent } = setup({ recent: true });
    expect(await handle({ kind: 'VERIFICATION_FAILED', institutionId: INST, credentialId: CRED }, JOB)).toBe('skipped_recent');
    expect(sent).toHaveLength(0);
  });

  it('throws a generic retryable error on SMTP failure (no recipient or server text)', async () => {
    const { handle } = setup({ failSend: true });
    const err = await handle({ kind: 'VERIFICATION_FAILED', credentialId: CRED }, JOB).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OpsAlertSendError);
    expect(String((err as Error).message)).not.toMatch(/ops@example|hunter2/);
  });

  it('rejects an invalid job without sending', async () => {
    const { handle, sent } = setup();
    await expect(handle({ kind: 'NOPE' }, JOB)).rejects.toBeInstanceOf(InvalidOpsAlertJobError);
    expect(sent).toHaveLength(0);
  });
});

describe('worker OPS_ALERT_EMAIL', () => {
  it('unset means log only; one address is accepted; lists and injection are refused', () => {
    expect(parseOpsAlertEmail({})).toBeUndefined();
    expect(parseOpsAlertEmail({ OPS_ALERT_EMAIL: 'ops@example.org' })).toBe('ops@example.org');
    for (const v of ['a@b.test,c@d.test', 'a@b.test\r\nBcc: x@y.test', 'nope', 'CHANGE_ME']) {
      expect(() => parseOpsAlertEmail({ OPS_ALERT_EMAIL: v }), v).toThrow();
    }
  });

  it('flows through loadWorkerConfig', () => {
    const env = { APP_DATABASE_URL: 'postgresql://u:p@localhost/db', SMTP_HOST: 'localhost', SMTP_FROM: 'a@b.test', WEB_BASE_URL: 'http://localhost:3000' };
    expect(loadWorkerConfig(env).opsAlertEmail).toBeUndefined();
    expect(loadWorkerConfig({ ...env, OPS_ALERT_EMAIL: 'ops@example.org' }).opsAlertEmail).toBe('ops@example.org');
  });
});
