// Unit tests for erasure.cleanup (T-109, ADR 0069 D8): job contract, storage listing, the ops alert id. No database.
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ERASURE_CLEANUP_QUEUE,
  InvalidErasureCleanupJobError,
  credentialStoragePrefix,
  enqueueErasureCleanup,
  erasureCleanupSingletonKey,
  holderStoragePrefix,
  parseErasureCleanupJobData,
} from './erasure-cleanup-job.js';
import { MemoryWorkerStorage, S3WorkerStorage, StorageError } from './card-storage.js';
import { opsAlertSingletonKey, parseOpsAlertJobData } from './ops-alert-job.js';
import { renderOpsAlert } from './ops-alert.js';

const I = '11111111-1111-4111-8111-111111111111';
const H = '22222222-2222-4222-8222-222222222222';
const C1 = '33333333-3333-4333-8333-333333333333';
const C2 = '44444444-4444-4444-8444-444444444444';

describe('erasure.cleanup job contract', () => {
  it('accepts exactly ids and drops everything else', () => {
    const j = parseErasureCleanupJobData({ institutionId: I, holderId: H.toUpperCase(), credentialIds: [C1, C2], fullName: 'Ada', token: 'secret' });
    expect(j).toEqual({ institutionId: I, holderId: H, credentialIds: [C1, C2] });
    expect(JSON.stringify(j)).not.toContain('Ada');
  });

  it.each([
    null,
    'x',
    {},
    { institutionId: I, holderId: H },
    { institutionId: I, holderId: 'nope', credentialIds: [] },
    { institutionId: 'nope', holderId: H, credentialIds: [] },
    { institutionId: I, holderId: H, credentialIds: ['../..'] },
    { institutionId: I, holderId: H, credentialIds: [C1, 7] },
  ])('rejects %j', (bad) => {
    expect(() => parseErasureCleanupJobData(bad)).toThrow(InvalidErasureCleanupJobError);
  });

  it('builds the two storage prefixes the API and card.render write under', () => {
    expect(holderStoragePrefix(I, H)).toBe(`institutions/${I}/holders/${H}/`);
    expect(credentialStoragePrefix(I, C1)).toBe(`institutions/${I}/credentials/${C1}/`);
  });

  it('enqueues one job per holder (singleton key) with ids only; a declined duplicate returns false', async () => {
    const sent: { name: string; data: object; options: Record<string, unknown> }[] = [];
    const boss = {
      send: (name: string, data: object, options: Record<string, unknown>) => {
        sent.push({ name, data, options });
        return Promise.resolve(sent.length === 1 ? 'job-1' : null);
      },
    };
    expect(await enqueueErasureCleanup(boss, { institutionId: I, holderId: H, credentialIds: [C1] })).toBe(true);
    expect(await enqueueErasureCleanup(boss, { institutionId: I, holderId: H, credentialIds: [C1] })).toBe(false);
    expect(sent[0]).toEqual({
      name: ERASURE_CLEANUP_QUEUE,
      data: { institutionId: I, holderId: H, credentialIds: [C1] },
      options: { singletonKey: erasureCleanupSingletonKey(H) },
    });
  });
});

describe('ops alert carries the holder id (ids only)', () => {
  it('parses, dedupes per holder and renders it', () => {
    const job = parseOpsAlertJobData({ kind: 'JOB_FAILED', queue: ERASURE_CLEANUP_QUEUE, institutionId: I, holderId: H, jobId: C1 });
    expect(job.holderId).toBe(H);
    expect(opsAlertSingletonKey(job)).toBe(`ops.alert:holder:${H}`);
    const mail = renderOpsAlert(job, new Date('2026-12-10T00:00:00Z'));
    expect(mail.text).toContain(`holder id: ${H}`);
    expect(() => parseOpsAlertJobData({ kind: 'JOB_FAILED', queue: 'q', holderId: 'Ada Lovelace' })).toThrow();
  });
});

describe('WorkerObjectStorage.list', () => {
  it('MemoryWorkerStorage lists by exact prefix only', async () => {
    const s = new MemoryWorkerStorage();
    await s.put(`institutions/${I}/holders/${H}/photo/a.jpg`, Buffer.from('a'), 'image/jpeg');
    await s.put(`institutions/${I}/holders/${H}x/photo/b.jpg`, Buffer.from('b'), 'image/jpeg');
    expect(await s.list(holderStoragePrefix(I, H))).toEqual([`institutions/${I}/holders/${H}/photo/a.jpg`]);
  });

  describe('S3WorkerStorage (ListObjectsV2 over a stubbed fetch)', () => {
    afterEach(() => vi.unstubAllGlobals());
    const cfg = { endpoint: 'http://s3.test:9000', region: 'us-east-1', bucket: 'igaro', accessKey: 'AK', secretKey: 'SK', forcePathStyle: true };
    const page = (keys: string[], next?: string) =>
      `<?xml version="1.0"?><ListBucketResult>${keys.map((k) => `<Contents><Key>${k}</Key></Contents>`).join('')}` +
      `<IsTruncated>${next ? 'true' : 'false'}</IsTruncated>${next ? `<NextContinuationToken>${next}</NextContinuationToken>` : ''}</ListBucketResult>`;

    it('signs a GET on the bucket with a sorted, encoded query and follows continuation tokens', async () => {
      const calls: { url: URL; auth: string }[] = [];
      const pages = [page(['a/1', 'a/2&amp;3'], 'tok+/='), page(['a/4'])];
      vi.stubGlobal('fetch', (u: URL, init: { headers: Record<string, string> }) => {
        calls.push({ url: u, auth: init.headers.authorization ?? '' });
        return Promise.resolve(new Response(pages.shift(), { status: 200 }));
      });
      const keys = await new S3WorkerStorage(cfg).list('a/');
      expect(keys).toEqual(['a/1', 'a/2&3', 'a/4']);
      expect(calls[0]!.url.pathname).toBe('/igaro');
      expect(calls[0]!.url.search).toBe('?list-type=2&prefix=a%2F');
      expect(calls[1]!.url.search).toBe('?continuation-token=tok%2B%2F%3D&list-type=2&prefix=a%2F');
      expect(calls[0]!.auth).toMatch(/^AWS4-HMAC-SHA256 Credential=AK\//);
    });

    it('fails with a generic StorageError (no URL, no key) on an error status or a network error', async () => {
      vi.stubGlobal('fetch', () => Promise.resolve(new Response('denied', { status: 403 })));
      await expect(new S3WorkerStorage(cfg).list('a/')).rejects.toBeInstanceOf(StorageError);
      vi.stubGlobal('fetch', () => Promise.reject(new Error('connect ECONNREFUSED s3.test')));
      const err = await new S3WorkerStorage(cfg).list('a/').catch((e: Error) => e);
      expect((err as Error).message).not.toContain('s3.test');
    });
  });
});
