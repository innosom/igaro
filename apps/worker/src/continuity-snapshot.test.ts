// Unit tests for the continuity.snapshot contract, the ops command arguments and its config (T-122). No database.
import { randomBytes, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { generateSigningKey, parseMasterKey } from '@igaro/core';
import { ConfigError, loadWorkerConfig } from './config.js';
import {
  continuityStoragePrefix,
  continuitySnapshotSingletonKey,
  enqueueContinuitySnapshot,
  InvalidContinuitySnapshotJobError,
  parseContinuitySnapshotJobData,
} from './continuity-snapshot-job.js';
import { parseEnqueueArgs, UsageError } from './continuity-snapshot-enqueue.js';
import { PGBOSS_QUEUES } from './pgboss-setup.js';

const id = () => randomUUID();

describe('continuity.snapshot job payload', () => {
  it('accepts exactly {institutionId, reason, snapshotId} and lower-cases ids', () => {
    const j = { institutionId: id().toUpperCase(), reason: 'DRILL', snapshotId: id() };
    expect(parseContinuitySnapshotJobData(j)).toEqual({ ...j, institutionId: j.institutionId.toLowerCase() });
  });

  it('refuses extra members (no names, tokens, keys), bad ids and unknown reasons', () => {
    const ok = { institutionId: id(), reason: 'INSTITUTION_EXIT', snapshotId: id() };
    for (const bad of [
      { ...ok, name: 'x' },
      { ...ok, token: 'x' },
      { ...ok, institutionId: 'nope' },
      { ...ok, snapshotId: undefined },
      { ...ok, reason: 'drill' },
      { ...ok, reason: 'ANYTHING' },
      null,
      [],
      'x',
    ]) {
      expect(() => parseContinuitySnapshotJobData(bad)).toThrow(InvalidContinuitySnapshotJobError);
    }
  });

  it('one FINAL job per institution at a time; every DRILL is its own job; ids only in the storage prefix', async () => {
    const inst = id();
    const a = { institutionId: inst, reason: 'INSTITUTION_EXIT' as const, snapshotId: id() };
    const b = { institutionId: inst, reason: 'PLATFORM_SHUTDOWN' as const, snapshotId: id() };
    expect(continuitySnapshotSingletonKey(a)).toBe(continuitySnapshotSingletonKey(b));
    const d1 = { ...a, reason: 'DRILL' as const };
    const d2 = { ...d1, snapshotId: id() };
    expect(continuitySnapshotSingletonKey(d1)).not.toBe(continuitySnapshotSingletonKey(d2));
    const sent: { options: Record<string, unknown> }[] = [];
    await enqueueContinuitySnapshot({ send: async (_n, _d, options) => { sent.push({ options }); return null; } }, a);
    expect(sent[0]?.options.singletonKey).toBe(continuitySnapshotSingletonKey(a));
    const sha = 'ab'.repeat(32);
    expect(continuityStoragePrefix(inst, a.snapshotId, sha)).toBe(`continuity/${inst}/${a.snapshotId}/${sha}/`);
  });

  it('the queue is created by the owner setup for external pg-boss mode', () => {
    expect(PGBOSS_QUEUES.map((q) => q.name)).toContain('continuity.snapshot');
  });
});

describe('ops command arguments (same rules as deploy/continuity-snapshot.sh)', () => {
  it('accepts the three valid shapes', () => {
    expect(parseEnqueueArgs(['--institution', 'eau', '--reason', 'INSTITUTION_EXIT'])).toEqual({ institution: 'eau', all: false, reason: 'INSTITUTION_EXIT', wait: false, waitSeconds: 300 });
    expect(parseEnqueueArgs(['--institution', 'eau', '--reason', 'DRILL'])).toEqual({ institution: 'eau', all: false, reason: 'DRILL', wait: false, waitSeconds: 300 });
    expect(parseEnqueueArgs(['--all', '--reason', 'PLATFORM_SHUTDOWN'])).toEqual({ all: true, reason: 'PLATFORM_SHUTDOWN', wait: false, waitSeconds: 300 });
  });

  it.each([
    [[]],
    [['--institution', 'eau']],
    [['--reason', 'DRILL']],
    [['--all', '--institution', 'eau', '--reason', 'DRILL']],
    [['--all', '--reason', 'DRILL']],
    [['--all', '--reason', 'INSTITUTION_EXIT']],
    [['--institution', 'eau', '--reason', 'PLATFORM_SHUTDOWN']],
    [['--institution', 'Bad Slug', '--reason', 'DRILL']],
    [['--institution', 'eau', '--reason', 'FINAL']],
    [['--institution', 'eau', '--reason']],
    [['--institution', 'eau', '--reason', 'DRILL', '--force']],
  ])('refuses %j', (argv) => {
    expect(() => parseEnqueueArgs(argv as string[])).toThrow(UsageError);
  });
});

describe('config', () => {
  const wrap = randomBytes(32).toString('base64');
  const key = generateSigningKey(parseMasterKey(wrap));
  const base = {
    WORKER_DATABASE_URL: 'postgresql://igaro_worker:pw@127.0.0.1:5432/igaro',
    SMTP_HOST: '127.0.0.1',
    SMTP_FROM: 'no-reply@igaro.test',
    WEB_BASE_URL: 'http://127.0.0.1:3000',
    DELIVERY_PAYLOAD_KEY: randomBytes(32).toString('base64'),
  };
  const head = { AUDIT_HEAD_WRAP_KEY: wrap, AUDIT_HEAD_SIGNING_KEY: key.encryptedPrivateKey, AUDIT_HEAD_KEY_ID: key.kid };
  const s3 = { S3_BUCKET: 'igaro', S3_ACCESS_KEY: 'ak', S3_SECRET_KEY: 'sk', S3_ENDPOINT: 'http://127.0.0.1:9000' };
  const CONT = 'postgresql://igaro_continuity:pw@127.0.0.1:5432/igaro';

  it('is off without the head key or storage; on with both; the continuity login is optional', () => {
    expect(loadWorkerConfig(base).continuity).toBeUndefined();
    expect(loadWorkerConfig({ ...base, ...head }).continuity).toBeUndefined();
    expect(loadWorkerConfig({ ...base, ...s3 }).continuity).toBeUndefined();
    expect(loadWorkerConfig({ ...base, ...head, ...s3 }).continuity).toMatchObject({ databaseUrl: undefined });
    expect(loadWorkerConfig({ ...base, ...head, ...s3, CONTINUITY_DATABASE_URL: CONT }).continuity?.databaseUrl).toBe(CONT);
  });

  it('refuses a continuity login that is the worker login, a placeholder, or has no head key; messages never echo the URL', () => {
    const run = (env: Record<string, string>) => {
      try {
        loadWorkerConfig({ ...base, ...env });
        return '';
      } catch (e) {
        expect(e).toBeInstanceOf(ConfigError);
        return (e as Error).message;
      }
    };
    expect(run({ ...head, ...s3, CONTINUITY_DATABASE_URL: base.WORKER_DATABASE_URL })).toMatch(/not the worker login/);
    expect(run({ ...head, ...s3, CONTINUITY_DATABASE_URL: 'postgresql://x:CHANGE_ME@h/db' })).toMatch(/CONTINUITY_DATABASE_URL/);
    expect(run({ ...head, ...s3, CONTINUITY_DATABASE_URL: 'postgresql://x:CHANGE_ME@h/db' })).not.toContain('CHANGE_ME');
    expect(run({ ...s3, CONTINUITY_DATABASE_URL: CONT })).toMatch(/needs AUDIT_HEAD_SIGNING_KEY/);
  });
});
