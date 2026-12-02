// card.rerender_scope and card.preview through real pg-boss (T-077): the API-side producers enqueue, the worker consumes,
// the fan-out creates one card.render per ACTIVE credential of the scope with the per-credential singleton key, and the
// card.render jobs write the cards. Real Postgres (scratch schemas), in-memory storage, a fake renderer.
// Skipped without DATABASE_URL.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { createTransport } from 'nodemailer';
import { createHarness, hasDatabase, type Harness } from '@igaro/db/testing';
import { BUILT_INS } from '@igaro/card-design';
import { connectProducerQueues, type ConnectedProducerQueues } from './card-render-producer.js';
import type { CardRenderer } from './card-render.js';
import { CARD_RENDER_QUEUE, cardRenderSingletonKey, cardStorageKeys } from './card-render-job.js';
import { CARD_PREVIEW_QUEUE, CARD_RERENDER_QUEUE, previewStorageKeys } from './card-design-job.js';
import { createFontLoader } from './card-fonts.js';
import { MemoryWorkerStorage } from './card-storage.js';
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

describe.skipIf(!hasDatabase)('card.rerender_scope and card.preview via pg-boss', () => {
  const schema = `pgboss_t077_${randomBytes(4).toString('hex')}`;
  let h: Harness;
  let admin: pg.Client;
  let pool: pg.Pool;
  let worker: WorkerHandle;
  let producer: ConnectedProducerQueues;
  const storage = new MemoryWorkerStorage();
  const lines: string[] = [];
  let renders = 0;
  const renderer: CardRenderer = {
    render: (req) => {
      renders += 1;
      return Promise.resolve({ png: solid(8, 8, [9, 9, 9]), backPng: req.hasBack ? solid(8, 8, [8, 8, 8]) : null, pdf: req.pdf ? Buffer.from('%PDF-fake') : null, blockedRequests: 0, fit: { shrunk: 0, truncated: 0 } });
    },
  };
  let typeId: string;
  const creds: string[] = [];
  let draft: string;

  async function addCredential(status: 'ACTIVE' | 'DRAFT'): Promise<string> {
    const id = h.uid();
    const t = h.A;
    const payload = {
      schemaVersion: 'igaro.credential.v1', credentialId: id, credentialNumber: 'IG-Q-1', institutionId: t.institutionId, issuerKeyId: t.kid,
      credentialType: 'T', holder: { fullName: 'Ada', externalId: 'S-1', photoSha256: '0'.repeat(64) }, attributes: {},
      issuedAt: '2026-11-26T10:00:00.000Z', expiresAt: null, salt: randomBytes(32).toString('base64url'),
    };
    await h.owner.query('BEGIN');
    await h.owner.query(
      `INSERT INTO credentials (id, institution_id, holder_id, type_id, credential_number, status, payload, data_hash,
         issuer_kid, signature, verification_token, holder_token_hash, issued_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6::credential_status,$7,'h',$8,'s',$9,$10,now(),now())`,
      [id, t.institutionId, t.holderId, typeId, `IG-${id.slice(-8)}`, status, JSON.stringify(payload), t.kid, randomBytes(16).toString('base64url'), `hh-${id}`],
    );
    if (status === 'ACTIVE') await h.owner.query(`INSERT INTO credential_events (id, institution_id, credential_id, type) VALUES ($1,$2,$3,'ISSUED')`, [h.uid(), t.institutionId, id]);
    await h.owner.query('COMMIT');
    return id;
  }

  beforeAll(async () => {
    h = await createHarness('t077q');
    admin = new pg.Client({ connectionString: url });
    await admin.connect();
    pool = new pg.Pool({ connectionString: url, options: `-c search_path=${h.schema}`, max: 4 });
    typeId = h.uid();
    await h.owner.query(`INSERT INTO credential_types (id, institution_id, code, name, kind, updated_at) VALUES ($1,$2,'QUEUE_ID','Queue ID','ID_CARD',now())`, [typeId, h.A.institutionId]);
    for (let i = 0; i < 3; i++) creds.push(await addCredential('ACTIVE'));
    draft = await addCredential('DRAFT');
    worker = await startWorker({
      databaseUrl: url as string,
      schema,
      logger: createLogger('debug', { write: (s: string) => void lines.push(s) }),
      pollingIntervalSeconds: 0.5,
      mail: { transport: createTransport({ jsonTransport: true }), from: 'iGARO <no-reply@igaro.test>', webBaseUrl: 'https://app.igaro.test' },
      cardRender: { pool, storage, renderer, verifyBaseUrl: 'https://verify.igaro.app', fonts: createFontLoader({ dir: '/nonexistent-card-fonts' }), assumeRole: 'igaro_worker' },
    });
    producer = await connectProducerQueues({ connectionString: url as string, schema });
  }, 90000);

  afterAll(async () => {
    await producer?.stop();
    await worker?.stop();
    await admin?.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin?.end();
    await h?.close();
  }, 60000);

  const jobs = async (name: string) =>
    (await admin.query<{ data: Record<string, unknown>; singleton_key: string }>(`SELECT data, singleton_key FROM "${schema}".job WHERE name = $1 ORDER BY created_on`, [name])).rows;

  it('a publish-time fan-out queues one card.render per ACTIVE credential and the worker re-renders them', async () => {
    // two identical enqueues back to back, as two quick publishes would do
    await Promise.all([
      producer.cardRerender.enqueue({ institutionId: h.A.institutionId, kind: 'ID_CARD', credentialTypeId: typeId }),
      producer.cardRerender.enqueue({ institutionId: h.A.institutionId, kind: 'ID_CARD', credentialTypeId: typeId }),
    ]);
    await waitFor(() => creds.every((id) => storage.objects.has(cardStorageKeys(h.A.institutionId, id).png)));
    for (const id of creds) expect(storage.objects.has(cardStorageKeys(h.A.institutionId, id).pdf)).toBe(true);
    expect(storage.objects.has(cardStorageKeys(h.A.institutionId, draft).png)).toBe(false);

    // the fan-out job carries ids only and uses the scope singleton key
    const fan = await jobs(CARD_RERENDER_QUEUE);
    expect(fan.length).toBeGreaterThanOrEqual(1);
    expect(fan[0]!.data).toEqual({ institutionId: h.A.institutionId, kind: 'ID_CARD', credentialTypeId: typeId });
    expect(fan[0]!.singleton_key).toBe(`card.rerender:${h.A.institutionId}:ID_CARD:${typeId}`);

    // exactly the ACTIVE credentials got a card.render, keyed per credential, ids only
    const rendersQueued = (await jobs(CARD_RENDER_QUEUE)).filter((j) => creds.includes(j.data.credentialId as string) || j.data.credentialId === draft);
    expect(new Set(rendersQueued.map((j) => j.data.credentialId))).toEqual(new Set(creds));
    for (const j of rendersQueued) {
      expect(Object.keys(j.data).sort()).toEqual(['credentialId', 'institutionId']);
      expect(j.singleton_key).toBe(cardRenderSingletonKey(j.data.credentialId as string));
    }
    expect(lines.join('\n')).not.toMatch(/verification_token|holder_token/);
  });

  it('a second publish after the first finished re-renders again (nothing is skipped as "already done")', async () => {
    const before = renders;
    await producer.cardRerender.enqueue({ institutionId: h.A.institutionId, kind: 'ID_CARD', credentialTypeId: typeId });
    await waitFor(() => renders >= before + creds.length);
  });

  it('a duplicate enqueue while one is queued resolves without throwing', async () => {
    await expect(
      Promise.all([
        producer.cardRerender.enqueue({ institutionId: h.A.institutionId, kind: 'CERTIFICATE', credentialTypeId: null }),
        producer.cardRerender.enqueue({ institutionId: h.A.institutionId, kind: 'CERTIFICATE', credentialTypeId: null }),
      ]),
    ).resolves.toBeDefined();
  });

  it('card.preview: the producer enqueues ids only and the worker writes the sample image and flips the row to READY', async () => {
    const previewId = h.uid();
    const template = BUILT_INS[0]!.template;
    await h.owner.query(`INSERT INTO card_design_previews (id, institution_id, kind, template) VALUES ($1,$2,'ID_CARD',$3::jsonb)`, [previewId, h.A.institutionId, JSON.stringify(template)]);
    await producer.cardPreview.enqueue({ institutionId: h.A.institutionId, previewId });
    await waitFor(async () => (await h.owner.query<{ status: string }>(`SELECT status FROM card_design_previews WHERE id = $1`, [previewId])).rows[0]!.status === 'READY');
    expect(storage.objects.has(previewStorageKeys(h.A.institutionId, previewId).front)).toBe(true);
    const j = (await jobs(CARD_PREVIEW_QUEUE)).find((x) => x.data.previewId === previewId)!;
    expect(j.data).toEqual({ institutionId: h.A.institutionId, previewId });
    expect(j.singleton_key).toBe(`card.preview:${previewId}`);
  });
});
