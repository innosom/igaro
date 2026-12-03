// Unit tests for the holder bulk jobs (T-083, ADR 0057): contract, producer, consumer with a fake API, HTTP client, config.
// The API side (items, signing, rate limits) is covered end to end in apps/api/src/holder-groups.test.ts. Test values only.
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { loadWorkerConfig, ConfigError } from './config.js';
import {
  HOLDER_BULK_ISSUE_QUEUE,
  HOLDER_BULK_NEW_LINKS_QUEUE,
  InvalidHolderBulkJobError,
  holderBulkSingletonKey,
  parseHolderBulkJobData,
} from './holder-bulk-job.js';
import { PgBossHolderBulkQueue } from './holder-bulk-producer.js';
import {
  failHolderBulk,
  HolderBulkApiError,
  HolderBulkIncompleteError,
  HttpHolderBulkApi,
  runHolderBulk,
  type BulkItemResponse,
  type BulkItemStatus,
  type HolderBulkApi,
} from './holder-bulk.js';
import { createLogger } from './logger.js';

const INST = '11111111-1111-4111-8111-111111111111';
const JOB_ID = '22222222-2222-4222-8222-222222222222';
const JOB = { institutionId: INST, jobId: JOB_ID };
const holder = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

class FakeApi implements HolderBulkApi {
  status = 'PENDING';
  kind: 'ISSUE' | 'NEW_LINKS' = 'ISSUE';
  items = new Map<string, { status: BulkItemStatus; reasonCode: string | null }>();
  calls: string[] = [];
  finishes: boolean[] = [];
  /** per-holder script: errors to throw (consumed in order) */
  errors = new Map<string, number[]>();
  /** holders the API will skip with a reason */
  skip = new Map<string, string>();
  inFlight = 0;
  maxInFlight = 0;
  constructor(ids: string[]) {
    for (const id of ids) this.items.set(id, { status: 'PENDING', reasonCode: null });
  }
  async start() {
    if (this.status === 'COMPLETED' || this.status === 'FAILED') return { kind: this.kind, status: this.status, items: [] };
    this.status = 'RUNNING';
    return { kind: this.kind, status: 'RUNNING', items: [...this.items].map(([holderId, v]) => ({ holderId, status: v.status })) };
  }
  async processItem(_job: unknown, holderId: string): Promise<BulkItemResponse> {
    this.calls.push(holderId);
    this.inFlight += 1;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    await new Promise((r) => setTimeout(r, 1));
    this.inFlight -= 1;
    const scripted = this.errors.get(holderId)?.shift();
    if (scripted !== undefined) throw new HolderBulkApiError(scripted);
    const it = this.items.get(holderId)!;
    if (it.status !== 'PENDING') return { status: it.status, reasonCode: it.reasonCode, credentialId: null, linksSent: 0, replayed: true };
    const why = this.skip.get(holderId);
    it.status = why ? 'SKIPPED' : 'DONE';
    it.reasonCode = why ?? null;
    return { status: it.status, reasonCode: it.reasonCode, credentialId: why ? null : 'c', linksSent: 0, replayed: false };
  }
  failItemError: number | undefined;
  async failItem(_job: unknown, holderId: string) {
    if (this.failItemError !== undefined) throw new HolderBulkApiError(this.failItemError);
    const it = this.items.get(holderId)!;
    if (it.status === 'PENDING') {
      it.status = 'FAILED';
      it.reasonCode = 'ITEM_REJECTED';
    }
  }
  async finish(_job: unknown, failed: boolean) {
    this.finishes.push(failed);
    const pending = [...this.items.values()].filter((v) => v.status === 'PENDING').length;
    if (!failed && pending > 0) throw new HolderBulkApiError(409);
    this.status = failed ? 'FAILED' : 'COMPLETED';
    return { status: this.status, counts: { pending, done: 0, skipped: 0, failed: 0 } };
  }
}

const lines: string[] = [];
const logger = createLogger('debug', { write: (s: string) => void lines.push(s) });
const deps = (api: HolderBulkApi, extra: object = {}) => ({ api, logger, ...extra });

describe('holder bulk contract and producer', () => {
  it('sends ids only to the queue of its kind, with a per-job singleton key', async () => {
    const calls: { name: string; data: object; opts: Record<string, unknown> }[] = [];
    const q = new PgBossHolderBulkQueue({ send: async (name, data, opts) => (calls.push({ name, data, opts }), 'id') });
    await q.enqueue({ kind: 'ISSUE', ...JOB });
    await q.enqueue({ kind: 'NEW_LINKS', ...JOB, extra: 'ignored' } as never);
    expect(calls).toEqual([
      { name: HOLDER_BULK_ISSUE_QUEUE, data: JOB, opts: { singletonKey: holderBulkSingletonKey(JOB_ID) } },
      { name: HOLDER_BULK_NEW_LINKS_QUEUE, data: JOB, opts: { singletonKey: `holders.bulk:${JOB_ID}` } },
    ]);
    expect([HOLDER_BULK_ISSUE_QUEUE, HOLDER_BULK_NEW_LINKS_QUEUE]).toEqual(['holders.bulk_issue', 'holders.bulk_new_links']);
  });
  it('parses only well-formed payloads', () => {
    expect(parseHolderBulkJobData({ ...JOB, x: 1 })).toEqual(JOB);
    expect(() => parseHolderBulkJobData({ institutionId: 'x', jobId: JOB_ID })).toThrow(InvalidHolderBulkJobError);
    expect(() => parseHolderBulkJobData({ institutionId: INST })).toThrow(InvalidHolderBulkJobError);
    expect(() => parseHolderBulkJobData(null)).toThrow(InvalidHolderBulkJobError);
  });
});

describe('runHolderBulk', () => {
  it('processes only PENDING items (mixed batch with skips), then finishes', async () => {
    const ids = [1, 2, 3, 4, 5].map(holder);
    const api = new FakeApi(ids);
    api.items.get(ids[0]!)!.status = 'DONE'; // done in an earlier run: not called again
    api.skip.set(ids[2]!, 'PHOTO_REQUIRED');
    api.skip.set(ids[3]!, 'HOLDER_ARCHIVED');
    await expect(runHolderBulk(deps(api), 'ISSUE', JOB)).resolves.toBe('completed');
    expect(api.calls.sort()).toEqual(ids.slice(1).sort());
    expect(api.finishes).toEqual([false]);
    expect([...api.items.values()].map((v) => v.status)).toEqual(['DONE', 'DONE', 'SKIPPED', 'SKIPPED', 'DONE']);
    // Idempotent: a repeated queue message does nothing.
    api.calls.length = 0;
    await expect(runHolderBulk(deps(api), 'ISSUE', JOB)).resolves.toBe('skipped_finished');
    expect(api.calls).toEqual([]);
  });

  it('runs items with bounded concurrency', async () => {
    const ids = Array.from({ length: 20 }, (_, i) => holder(i + 1));
    const api = new FakeApi(ids);
    await runHolderBulk(deps(api, { concurrency: 3 }), 'ISSUE', JOB);
    expect(api.maxInFlight).toBeGreaterThan(1);
    expect(api.maxInFlight).toBeLessThanOrEqual(3);
    const one = new FakeApi(ids);
    await runHolderBulk(deps(one, { concurrency: 1 }), 'ISSUE', JOB);
    expect(one.maxInFlight).toBe(1);
  });

  it('a transient failure leaves the item pending and throws so the job is retried; the retry completes it', async () => {
    const ids = [1, 2, 3].map(holder);
    const api = new FakeApi(ids);
    api.errors.set(ids[1]!, [503]);
    await expect(runHolderBulk(deps(api), 'ISSUE', JOB)).rejects.toBeInstanceOf(HolderBulkIncompleteError);
    expect(api.items.get(ids[1]!)!.status).toBe('PENDING');
    expect(api.finishes).toEqual([]);
    api.calls.length = 0;
    await expect(runHolderBulk(deps(api), 'ISSUE', JOB)).resolves.toBe('completed');
    expect(api.calls).toEqual([ids[1]]); // only the pending one
  });

  it('stops hammering a dead API after N transient failures in a row', async () => {
    const ids = Array.from({ length: 30 }, (_, i) => holder(i + 1));
    const api = new FakeApi(ids);
    for (const id of ids) api.errors.set(id, [0, 0, 0]);
    await expect(runHolderBulk(deps(api, { concurrency: 1, maxConsecutiveTransient: 3 }), 'ISSUE', JOB)).rejects.toBeInstanceOf(HolderBulkIncompleteError);
    expect(api.calls.length).toBe(3);
  });

  it('stops quietly when the API says the job already finished (409), and ignores a refused item (4xx)', async () => {
    const ids = [1, 2, 3].map(holder);
    const gone = new FakeApi(ids);
    gone.errors.set(ids[0]!, [409]);
    await expect(runHolderBulk(deps(gone, { concurrency: 1 }), 'ISSUE', JOB)).resolves.toBe('skipped_finished');
    expect(gone.calls).toEqual([ids[0]]);

    // T-085 L3: a refused item (4xx) is recorded FAILED with a fixed reason and the job still completes.
    const refused = new FakeApi(ids);
    refused.errors.set(ids[1]!, [404]);
    await expect(runHolderBulk(deps(refused, { concurrency: 1 }), 'ISSUE', JOB)).resolves.toBe('completed');
    expect(refused.calls).toEqual(ids);
    expect(refused.items.get(ids[1]!)).toEqual({ status: 'FAILED', reasonCode: 'ITEM_REJECTED' });
    expect(refused.items.get(ids[2]!)!.status).toBe('DONE');

    // If the failure cannot be recorded, the run is retried rather than hiding the item.
    const stuck = new FakeApi(ids);
    stuck.errors.set(ids[1]!, [404]);
    stuck.failItemError = 503;
    await expect(runHolderBulk(deps(stuck, { concurrency: 1 }), 'ISSUE', JOB)).rejects.toBeInstanceOf(HolderBulkIncompleteError);
  });

  it('also calls items whose card render or email was never queued (deliveryPending)', async () => {
    const ids = [1, 2].map(holder);
    const api = new FakeApi(ids);
    api.items.get(ids[0]!)!.status = 'DONE';
    const start = api.start.bind(api);
    api.start = async () => ({ ...(await start()), items: [{ holderId: ids[0]!, status: 'DONE' as const, deliveryPending: true }, { holderId: ids[1]!, status: 'PENDING' as const }] });
    await expect(runHolderBulk(deps(api, { concurrency: 1 }), 'ISSUE', JOB)).resolves.toBe('completed');
    expect(api.calls).toEqual(ids);
  });

  it('refuses a job queued on the wrong queue and does not start work', async () => {
    const api = new FakeApi([holder(1)]);
    api.kind = 'NEW_LINKS';
    await expect(runHolderBulk(deps(api), 'ISSUE', JOB)).resolves.toBe('skipped_finished');
    expect(api.calls).toEqual([]);
    expect(api.finishes).toEqual([true]); // the job is closed, not left RUNNING
    expect(api.status).toBe('FAILED');
  });

  it('new links use the same loop', async () => {
    const ids = [1, 2].map(holder);
    const api = new FakeApi(ids);
    api.kind = 'NEW_LINKS';
    api.skip.set(ids[1]!, 'NO_ACTIVE_CREDENTIAL');
    await expect(runHolderBulk(deps(api), 'NEW_LINKS', JOB)).resolves.toBe('completed');
    expect([...api.items.values()].map((v) => v.reasonCode)).toEqual([null, 'NO_ACTIVE_CREDENTIAL']);
  });

  it('failHolderBulk marks the job failed; a malformed payload is rejected before any call', async () => {
    const api = new FakeApi([holder(1)]);
    await failHolderBulk(deps(api), JOB);
    expect(api.finishes).toEqual([true]);
    await expect(runHolderBulk(deps(api), 'ISSUE', { institutionId: 'x' })).rejects.toBeInstanceOf(InvalidHolderBulkJobError);
  });

  it('logs ids, counts and codes only', async () => {
    const ids = [1, 2].map(holder);
    const api = new FakeApi(ids);
    api.skip.set(ids[1]!, 'HOLDER_ARCHIVED');
    lines.length = 0;
    await runHolderBulk(deps(api), 'ISSUE', JOB);
    const out = lines.join('');
    expect(out).toContain('holder bulk');
    expect(out).not.toMatch(/token|salt|attributes|email|fullName/i);
  });
});

describe('HttpHolderBulkApi', () => {
  const mk = (res: () => Response | Promise<Response>, seen: { url?: string; init?: RequestInit } = {}) =>
    new HttpHolderBulkApi({
      baseUrl: 'http://api.test/api/v1/',
      token: 'secret-token-for-tests-0123456789abcdef',
      fetchImpl: (async (url: string, init: RequestInit) => {
        seen.url = url;
        seen.init = init;
        return res();
      }) as unknown as typeof fetch,
    });

  it('calls the three internal routes with the bearer secret and ids only', async () => {
    const seen: { url?: string; init?: RequestInit } = {};
    const api = mk(() => new Response(JSON.stringify({ kind: 'ISSUE', status: 'RUNNING', items: [] })), seen);
    await api.start(JOB);
    expect(seen.url).toBe(`http://api.test/api/v1/internal/holders/bulk/jobs/${JOB_ID}/start`);
    expect((seen.init!.headers as Record<string, string>).authorization).toBe('Bearer secret-token-for-tests-0123456789abcdef');
    expect(JSON.parse(String(seen.init!.body))).toEqual({ institutionId: INST });
    await api.processItem(JOB, holder(1));
    expect(seen.url).toBe(`http://api.test/api/v1/internal/holders/bulk/jobs/${JOB_ID}/items/${holder(1)}`);
    await api.finish(JOB, true);
    expect(JSON.parse(String(seen.init!.body))).toEqual({ institutionId: INST, failed: true });
    await api.finish(JOB, false);
    expect(JSON.parse(String(seen.init!.body))).toEqual({ institutionId: INST });
  });

  it('turns failures into a generic error with only the status', async () => {
    await expect(mk(() => new Response('{"error":"boom secret"}', { status: 503 })).start(JOB)).rejects.toMatchObject({ status: 503, message: 'holder bulk api call failed (503)' });
    const net = new HttpHolderBulkApi({
      baseUrl: 'http://api.test/x',
      token: 't',
      fetchImpl: (async () => {
        throw new Error('connect ECONNREFUSED http://api.test/x?secret');
      }) as unknown as typeof fetch,
    });
    const err = await net.start(JOB).catch((e: Error) => e);
    expect(err).toMatchObject({ status: 0, message: 'holder bulk api call failed (0)' });
  });

  it('a 200 with a body that is not JSON is a status-only error that does not echo the body', async () => {
    const err = await mk(() => new Response('<html>secret-body</html>', { status: 200 })).start(JOB).catch((e: Error) => e);
    expect(err).toBeInstanceOf(HolderBulkApiError);
    expect(err).toMatchObject({ status: 200, message: 'holder bulk api call failed (200)' });
    expect(String((err as Error).message) + String((err as Error).stack)).not.toContain('secret-body');
  });
});

describe('holder bulk config', () => {
  const base = {
    APP_DATABASE_URL: 'postgresql://igaro_app:pw@127.0.0.1:5432/igaro',
    SMTP_HOST: '127.0.0.1',
    SMTP_FROM: 'no-reply@igaro.test',
    WEB_BASE_URL: 'http://127.0.0.1:3000',
    DELIVERY_PAYLOAD_KEY: randomBytes(32).toString('base64'),
  };
  const token = randomBytes(32).toString('base64url');
  it('is off by default and on with the internal API url and token (no storage needed)', () => {
    expect(loadWorkerConfig(base).holderBulk).toBeUndefined();
    const c = loadWorkerConfig({ ...base, INTERNAL_API_URL: 'http://127.0.0.1:4000/api/v1/', INTERNAL_API_TOKEN: token });
    expect(c.holderBulk).toEqual({ apiUrl: 'http://127.0.0.1:4000/api/v1', token });
    expect(c.importBatch).toBeUndefined(); // still needs S3
  });
  it('refuses a half-set pair without echoing the token', () => {
    expect(() => loadWorkerConfig({ ...base, INTERNAL_API_TOKEN: token })).toThrow(ConfigError);
    try {
      loadWorkerConfig({ ...base, INTERNAL_API_TOKEN: token });
    } catch (e) {
      expect((e as Error).message).not.toContain(token);
    }
  });
});
