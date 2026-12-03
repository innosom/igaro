// Integration for holders.bulk_issue / holders.bulk_new_links (T-083): real pg-boss on Postgres ($DATABASE_URL, scratch
// pg-boss schema), the producer used by the API, and a fake internal API. The API side is covered end to end in
// apps/api/src/holder-groups.test.ts. Skipped without DATABASE_URL. Test values only.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { createTransport } from 'nodemailer';
import { connectProducerQueues, type ConnectedProducerQueues } from './card-render-producer.js';
import { HOLDER_BULK_ISSUE_QUEUE, holderBulkSingletonKey } from './holder-bulk-job.js';
import { HolderBulkApiError, type HolderBulkApi } from './holder-bulk.js';
import { createLogger } from './logger.js';
import { startWorker, type WorkerHandle } from './worker.js';

const url = process.env.DATABASE_URL;
const INST = '11111111-1111-4111-8111-111111111111';
const J_ISSUE = '22222222-2222-4222-8222-222222222222';
const J_LINKS = '33333333-3333-4333-8333-333333333333';
const J_FAIL = '44444444-4444-4444-8444-444444444444';
const HOLDER = '55555555-5555-4555-8555-555555555555';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond: () => boolean | Promise<boolean>, ms = 20000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await cond()) return;
    await sleep(100);
  }
  throw new Error('timed out waiting for condition');
}

describe.skipIf(!url)('holder bulk jobs via pg-boss (needs Postgres at DATABASE_URL)', () => {
  const schema = `pgboss_t083_${randomBytes(4).toString('hex')}`;
  const idleSchema = `pgboss_t083i_${randomBytes(4).toString('hex')}`;
  const logLines: string[] = [];
  const finished: Record<string, boolean[]> = {};
  const itemCalls: string[] = [];
  let admin: pg.Client;
  let worker: WorkerHandle;
  let producer: ConnectedProducerQueues;
  let idleProducer: ConnectedProducerQueues;

  const api: HolderBulkApi = {
    async start(job) {
      if (job.jobId === J_FAIL) throw new HolderBulkApiError(503); // the API is down for this job
      return { kind: job.jobId === J_LINKS ? 'NEW_LINKS' : 'ISSUE', status: 'RUNNING', items: [{ holderId: HOLDER, status: 'PENDING' }] };
    },
    async processItem(job, holderId) {
      itemCalls.push(`${job.jobId}:${holderId}`);
      return { status: 'DONE', reasonCode: null, credentialId: null, linksSent: 0, replayed: false };
    },
    async failItem() {},
    async finish(job, failed) {
      (finished[job.jobId] ??= []).push(failed);
      return { status: failed ? 'FAILED' : 'COMPLETED', counts: { pending: 0, done: 1, skipped: 0, failed: 0 } };
    },
  };
  const jobRows = async (sch: string, queue: string, jobId: string) =>
    (await admin.query(`SELECT state FROM "${sch}".job WHERE name = $1 AND singleton_key = $2`, [queue, holderBulkSingletonKey(jobId)])).rows as { state: string }[];

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: url });
    await admin.connect();
    const logger = createLogger('debug', { write: (s: string) => void logLines.push(s) });
    worker = await startWorker({
      databaseUrl: url as string,
      schema,
      logger,
      pollingIntervalSeconds: 0.5,
      mail: { transport: createTransport({ jsonTransport: true }), from: 'iGARO <no-reply@igaro.test>', webBaseUrl: 'https://app.igaro.test' },
      holderBulk: { api },
    });
    producer = await connectProducerQueues({ connectionString: url as string, schema });
    idleProducer = await connectProducerQueues({ connectionString: url as string, schema: idleSchema });
  }, 90000);

  afterAll(async () => {
    await producer?.stop();
    await idleProducer?.stop();
    await worker?.stop();
    await admin?.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin?.query(`DROP SCHEMA IF EXISTS "${idleSchema}" CASCADE`);
    await admin?.end();
  }, 60000);

  it('runs a queued issue job and a queued new-links job, each on its own queue', async () => {
    await producer.holderBulk.enqueue({ kind: 'ISSUE', institutionId: INST, jobId: J_ISSUE });
    await producer.holderBulk.enqueue({ kind: 'NEW_LINKS', institutionId: INST, jobId: J_LINKS });
    await waitFor(() => (finished[J_ISSUE] ?? []).length > 0 && (finished[J_LINKS] ?? []).length > 0);
    expect(finished[J_ISSUE]).toEqual([false]);
    expect(finished[J_LINKS]).toEqual([false]);
    expect(itemCalls).toEqual(expect.arrayContaining([`${J_ISSUE}:${HOLDER}`, `${J_LINKS}:${HOLDER}`]));
    await waitFor(async () => (await jobRows(schema, HOLDER_BULK_ISSUE_QUEUE, J_ISSUE)).some((r) => r.state === 'completed'));
    expect(logLines.join('')).toContain('holder bulk job done');
  }, 40000);

  it('marks the job FAILED when the last attempt fails', async () => {
    // retryLimit 0 on this job: the first attempt is the last one.
    await rawSend({ institutionId: INST, jobId: J_FAIL }, { retryLimit: 0, singletonKey: holderBulkSingletonKey(J_FAIL) });
    await waitFor(() => (finished[J_FAIL] ?? []).length > 0);
    expect(finished[J_FAIL]).toEqual([true]);
    await waitFor(async () => (await jobRows(schema, HOLDER_BULK_ISSUE_QUEUE, J_FAIL)).some((r) => r.state === 'failed'));
  }, 40000);

  it('a second enqueue for the same job is a declined no-op (singleton key)', async () => {
    await idleProducer.holderBulk.enqueue({ kind: 'ISSUE', institutionId: INST, jobId: J_ISSUE });
    await idleProducer.holderBulk.enqueue({ kind: 'ISSUE', institutionId: INST, jobId: J_ISSUE });
    expect(await jobRows(idleSchema, HOLDER_BULK_ISSUE_QUEUE, J_ISSUE)).toHaveLength(1);
  });

  it('drops a malformed payload instead of retrying it', async () => {
    const before = finished[J_ISSUE]?.length ?? 0;
    await rawSend({ institutionId: 'nope', jobId: J_ISSUE });
    await sleep(2500);
    expect(finished[J_ISSUE]?.length ?? 0).toBe(before);
    expect(logLines.join('')).toContain('invalid job dropped');
  }, 20000);

  async function rawSend(data: object, options: Record<string, unknown> = {}): Promise<void> {
    const { PgBoss } = await import('pg-boss');
    const boss = new PgBoss({ connectionString: url as string, schema, supervise: false, schedule: false, max: 1 });
    boss.on('error', () => undefined);
    await boss.start();
    try {
      await boss.send(HOLDER_BULK_ISSUE_QUEUE, data, options);
    } finally {
      await boss.stop({ graceful: true, timeout: 3000 });
    }
  }
});
