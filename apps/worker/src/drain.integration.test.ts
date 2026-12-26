// Integration for queue draining (T-144 part 4, ADR 0092): real pg-boss on a scratch schema ($DATABASE_URL, owner login).
// Skipped without DATABASE_URL. Uses the same work options as email.deliver and card.render, with a fake handler.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { PgBoss } from 'pg-boss';
import { BULK_JOB_PRIORITY, drainWorkOptions, settleEach } from './drain.js';
import { HOLDER_DELIVERY_QUEUE_OPTIONS } from './holder-delivery-job.js';

const url = process.env.DATABASE_URL;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond: () => boolean, ms = 20000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return;
    await sleep(50);
  }
  throw new Error('timed out waiting for condition');
}

describe.skipIf(!url)('queue draining (needs Postgres at DATABASE_URL)', () => {
  const schema = `pgboss_t144_${randomBytes(4).toString('hex')}`;
  let boss: PgBoss;
  let admin: pg.Client;

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: url });
    await admin.connect();
    boss = new PgBoss({ connectionString: url as string, schema, max: 4 });
    boss.on('error', () => undefined);
    await boss.start();
  });
  afterAll(async () => {
    await boss?.stop({ graceful: true, timeout: 5000 });
    await admin?.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin?.end();
  });

  async function setup(queue: string): Promise<void> {
    await boss.createQueue(queue, { ...HOLDER_DELIVERY_QUEUE_OPTIONS, retryDelay: 1, retryBackoff: false });
  }

  it('drains a backlog without a 2 s wait between jobs, in priority then arrival order', async () => {
    const queue = 'drain.order';
    await setup(queue);
    const done: string[] = [];
    // 12 bulk jobs first, then one interactive job that must overtake the bulk jobs not yet fetched.
    // 'short' policy allows one queued job per singleton key, so every job gets its own key, as in production.
    for (let i = 0; i < 12; i++) {
      await boss.send(queue, { n: `bulk-${i}` }, { priority: BULK_JOB_PRIORITY, singletonKey: `bulk-${i}` });
      await sleep(5); // created_on is read with ms resolution: keep arrival order distinguishable
    }
    await boss.send(queue, { n: 'single' }, { singletonKey: 'single' });
    const started = Date.now();
    await boss.work<{ n: string }>(queue, drainWorkOptions(5, 2), async (jobs) =>
      settleEach(jobs, async (j) => {
        done.push(j.data.n);
      }),
    );
    await waitFor(() => done.length === 13);
    // Sequential pg-boss polling at 2 s would need 26 s for 13 jobs; a drain needs far less than one poll per batch.
    expect(Date.now() - started).toBeLessThan(8000);
    expect(done[0]).toBe('single');
    expect(done.slice(1)).toEqual(Array.from({ length: 12 }, (_v, i) => `bulk-${i}`));
  }, 40000);

  it('a failing job retries alone: its neighbours are not re-run (at most once)', async () => {
    const queue = 'drain.fail';
    await setup(queue);
    const runs = new Map<string, number>();
    for (const n of ['ok-1', 'bad', 'ok-2']) await boss.send(queue, { n }, { singletonKey: n });
    await boss.work<{ n: string }>(queue, drainWorkOptions(5, 1), async (jobs) =>
      settleEach(jobs, async (j) => {
        runs.set(j.data.n, (runs.get(j.data.n) ?? 0) + 1);
        if (j.data.n === 'bad' && (runs.get('bad') ?? 0) < 2) throw new Error('boom');
      }),
    );
    await waitFor(() => (runs.get('bad') ?? 0) >= 2);
    await sleep(1500);
    expect(runs.get('ok-1')).toBe(1);
    expect(runs.get('ok-2')).toBe(1);
    expect(runs.get('bad')).toBe(2);
  }, 40000);
});
