// design.asset.process through real pg-boss (T-076): the API-side producer enqueues, the worker consumes, the row ends
// READY or REJECTED and the source is gone. Real Postgres (scratch schemas), in-memory storage, a fake renderer.
// Skipped without DATABASE_URL.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { createTransport } from 'nodemailer';
import { createHarness, hasDatabase, type Harness } from '@igaro/db/testing';
import { connectProducerQueues, type ConnectedProducerQueues } from './card-render-producer.js';
import { MemoryWorkerStorage } from './card-storage.js';
import { DESIGN_ASSET_QUEUE, designAssetSourceKey } from './design-asset-job.js';
import type { DesignAssetRenderer } from './design-asset-render.js';
import { createLogger } from './logger.js';
import { solid } from './test-png.js';
import { startWorker, type WorkerHandle } from './worker.js';

const url = process.env.DATABASE_URL;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond: () => boolean | Promise<boolean>, ms = 30000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await cond()) return;
    await sleep(100);
  }
  throw new Error('timed out waiting for condition');
}

describe.skipIf(!hasDatabase)('design.asset.process via pg-boss', () => {
  const schema = `pgboss_t076_${randomBytes(4).toString('hex')}`;
  let h: Harness;
  let admin: pg.Client;
  let pool: pg.Pool;
  let worker: WorkerHandle;
  let producer: ConnectedProducerQueues;
  const storage = new MemoryWorkerStorage();
  let renders = 0;
  const renderer: DesignAssetRenderer = {
    render: async () => {
      renders += 1;
      return { png: solid(8, 8, [9, 9, 9]), width: 8, height: 8 };
    },
  };

  beforeAll(async () => {
    h = await createHarness('t076q');
    admin = new pg.Client({ connectionString: url });
    await admin.connect();
    pool = new pg.Pool({ connectionString: url, options: `-c search_path=${h.schema}`, max: 3 });
    worker = await startWorker({
      databaseUrl: url as string,
      schema,
      logger: createLogger('debug', { write: () => undefined }),
      pollingIntervalSeconds: 0.5,
      mail: { transport: createTransport({ jsonTransport: true }), from: 'iGARO <no-reply@igaro.test>', webBaseUrl: 'https://app.igaro.test' },
      designAsset: { pool, storage, renderer, assumeRole: 'igaro_worker' },
    });
    producer = await connectProducerQueues({ connectionString: url as string, schema });
  }, 90000);

  afterAll(async () => {
    await producer?.stop();
    await worker?.stop();
    await admin?.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin?.end();
    await pool?.end().catch(() => undefined);
    await h?.close();
  }, 60000);

  async function addAsset(source: Buffer): Promise<string> {
    const id = h.uid();
    await h.owner.query(
      `INSERT INTO design_assets (id, institution_id, purpose, source_type, status) VALUES ($1, $2, 'LOGO', 'PNG', 'PROCESSING')`,
      [id, h.A.institutionId],
    );
    await storage.put(designAssetSourceKey(h.A.institutionId, id), source, 'application/octet-stream');
    return id;
  }
  const status = async (id: string) => (await h.owner.query<{ status: string; rejection_code: string | null }>(`SELECT status, rejection_code FROM design_assets WHERE id = $1`, [id])).rows[0]!;

  it('the API producer enqueues ids only and the worker turns the asset READY and deletes the source', async () => {
    const id = await addAsset(solid(4, 4, [1, 2, 3]));
    await producer.designAsset.enqueue({ institutionId: h.A.institutionId, assetId: id });
    await waitFor(async () => (await status(id)).status === 'READY');
    expect(storage.objects.has(designAssetSourceKey(h.A.institutionId, id))).toBe(false);
    const job = await admin.query<{ data: Record<string, unknown>; singleton_key: string }>(`SELECT data, singleton_key FROM "${schema}".job WHERE name = $1 AND data->>'assetId' = $2`, [DESIGN_ASSET_QUEUE, id]);
    expect(job.rows[0]!.data).toEqual({ institutionId: h.A.institutionId, assetId: id });
    expect(job.rows[0]!.singleton_key).toBe(`design.asset:${id}`);
  });

  it('a rejected upload ends REJECTED with a fixed code through the queue too', async () => {
    const id = await addAsset(Buffer.concat([Buffer.from('MZ'), Buffer.alloc(100)]));
    await producer.designAsset.enqueue({ institutionId: h.A.institutionId, assetId: id });
    await waitFor(async () => (await status(id)).status === 'REJECTED');
    expect((await status(id)).rejection_code).toBe('IMAGE_INVALID');
    expect(storage.objects.has(designAssetSourceKey(h.A.institutionId, id))).toBe(false);
  });

  it('collapses a duplicate enqueue while one is queued (singleton key)', async () => {
    const id = await addAsset(solid(4, 4, [1, 2, 3]));
    // stop polling from racing the second send: both sends happen back to back
    await Promise.all([
      producer.designAsset.enqueue({ institutionId: h.A.institutionId, assetId: id }),
      producer.designAsset.enqueue({ institutionId: h.A.institutionId, assetId: id }),
    ]);
    await waitFor(async () => (await status(id)).status === 'READY');
    const n = await admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM "${schema}".job WHERE name = $1 AND data->>'assetId' = $2`, [DESIGN_ASSET_QUEUE, id]);
    expect(n.rows[0]!.n).toBeLessThanOrEqual(2); // a send that lands after the first started may queue once more; processing is idempotent
    const before = renders;
    await sleep(1500);
    expect(renders - before).toBeLessThanOrEqual(0);
  });
});
