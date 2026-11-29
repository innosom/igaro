// Ops alert hand-off and config (T-065, ADR 0047). No database needed.
import { describe, expect, it } from 'vitest';
import { ConfigError, parseOpsAlertEmail } from './config.js';
import { MemoryOpsAlertQueue, type OpsAlertJob, type OpsAlertQueue } from './notifications.js';
import { raiseOpsAlert } from './ops-alert.js';

const ID1 = '11111111-1111-4111-8111-111111111111';
const ID2 = '22222222-2222-4222-8222-222222222222';

function logger() {
  const lines: Record<string, unknown>[] = [];
  const log = { error: (o: Record<string, unknown>) => void lines.push(o) };
  return { lines, log: log as never };
}

describe('raiseOpsAlert', () => {
  it('does nothing without a queue (OPS_ALERT_EMAIL unset: log only)', () => {
    const { log, lines } = logger();
    expect(() => raiseOpsAlert(undefined, log, { kind: 'VERIFICATION_FAILED', credentialId: ID2 })).not.toThrow();
    expect(lines).toEqual([]);
  });

  it('hands over ids only, even if the caller passes more', () => {
    const q = new MemoryOpsAlertQueue();
    const sneaky = { kind: 'VERIFICATION_FAILED', institutionId: ID1, credentialId: ID2, token: 'SECRET', ip: '203.0.113.9', salt: 'S' } as OpsAlertJob;
    raiseOpsAlert(q, undefined, sneaky);
    expect(q.jobs).toEqual([{ kind: 'VERIFICATION_FAILED', institutionId: ID1, credentialId: ID2 }]);
  });

  it('never throws or rejects when the queue fails, and logs only the kind', async () => {
    const { log, lines } = logger();
    const q = new MemoryOpsAlertQueue();
    q.fail = true;
    expect(() => raiseOpsAlert(q, log, { kind: 'CARD_INTEGRITY_FAILURE', credentialId: ID2 })).not.toThrow();
    await new Promise((r) => setTimeout(r, 10));
    expect(lines).toEqual([{ event: 'ops_alert.enqueue_failed', kind: 'CARD_INTEGRITY_FAILURE' }]);

    const throwing: OpsAlertQueue = {
      enqueue: () => {
        throw new Error('sync boom');
      },
    };
    expect(() => raiseOpsAlert(throwing, log, { kind: 'VERIFICATION_FAILED', credentialId: ID2 })).not.toThrow();
  });

  it('does not wait for the queue (the request path stays fast)', () => {
    const slow: OpsAlertQueue = { enqueue: () => new Promise(() => undefined) };
    const started = Date.now();
    raiseOpsAlert(slow, undefined, { kind: 'VERIFICATION_FAILED', credentialId: ID2 });
    expect(Date.now() - started).toBeLessThan(50);
  });
});

describe('OPS_ALERT_EMAIL', () => {
  it('unset or blank means log only', () => {
    expect(parseOpsAlertEmail({})).toBeUndefined();
    expect(parseOpsAlertEmail({ OPS_ALERT_EMAIL: '  ' })).toBeUndefined();
  });
  it('accepts one address', () => {
    expect(parseOpsAlertEmail({ OPS_ALERT_EMAIL: 'ops@example.org' })).toBe('ops@example.org');
  });
  it('rejects lists, header injection, malformed values and placeholders', () => {
    for (const v of ['a@b.test,c@d.test', 'a@b.test\r\nBcc: x@y.test', 'not-an-email', 'a b@c.test', 'CHANGE_ME']) {
      expect(() => parseOpsAlertEmail({ OPS_ALERT_EMAIL: v }), v).toThrow(ConfigError);
    }
  });
});
