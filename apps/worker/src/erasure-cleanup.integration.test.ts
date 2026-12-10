// Integration for holder erasure in the worker (T-109, ADR 0069 D8, acceptance E6 and E8): real Postgres (scratch
// schema, igaro_worker role with RLS), in-memory storage, real pg-boss for the queue path. Skipped without DATABASE_URL.
// Erased fixtures are produced the way the API does it (ERASED event + igaro_erase_credential_payload + holder row),
// as igaro_app with a tenant session. Test values only.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { createTransport } from 'nodemailer';
import { createHarness, hasDatabase, type Harness } from '@igaro/db/testing';
import { runCardRender, type CardRenderer } from './card-render.js';
import { cardStorageKeys } from './card-render-job.js';
import { connectProducerQueues, type ConnectedProducerQueues } from './card-render-producer.js';
import { MemoryWorkerStorage, StorageError, type WorkerObjectStorage } from './card-storage.js';
import { createFontLoader } from './card-fonts.js';
import {
  ERASURE_CLEANUP_QUEUE,
  credentialStoragePrefix,
  holderStoragePrefix,
} from './erasure-cleanup-job.js';
import { ErasureCleanupIncompleteError, cleanupErasedHolder, runErasureCleanup, sweepErasedHolders } from './erasure-cleanup.js';
import { runHolderDelivery } from './holder-delivery.js';
import { sealHolderDelivery } from './holder-delivery-job.js';
import { createLogger } from './logger.js';
import { startWorker, type WorkerHandle } from './worker.js';

const url = process.env.DATABASE_URL;
const HEX = 'a'.repeat(64);
const SENTINEL_NAME = 'Sentinel Erasee';
const SENTINEL_EMAIL = 'sentinel.erasee@example.test';
const SENTINEL_EXT = 'EXT-SENTINEL-77';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond: () => boolean | Promise<boolean>, ms = 30000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await cond()) return;
    await sleep(100);
  }
  throw new Error('timed out waiting for condition');
}

describe.skipIf(!hasDatabase)('holder erasure in the worker (needs Postgres at DATABASE_URL)', () => {
  const schema = `pgboss_t109_${randomBytes(4).toString('hex')}`;
  let h: Harness;
  let pool: pg.Pool;
  let admin: pg.Client;
  let worker: WorkerHandle;
  let producer: ConnectedProducerQueues;
  const lines: string[] = [];
  const logger = createLogger('debug', { write: (s: string) => void lines.push(s) });
  const storage = new MemoryWorkerStorage();
  const deps = (s: WorkerObjectStorage = storage) => ({ pool, storage: s, logger, assumeRole: 'igaro_worker' });
  const instA = () => h.A.institutionId;

  // ---- fixtures ---------------------------------------------------------------------------------
  async function tx<T>(role: 'owner' | 'app', institution: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = h.owner;
    await c.query('BEGIN');
    try {
      await c.query(`SELECT set_config('app.institution_id', $1, true)`, [institution]);
      if (role === 'owner') await c.query(`SELECT set_config('app.is_platform_admin', 'true', true)`);
      else await c.query('SET LOCAL ROLE igaro_app');
      const out = await fn(c);
      await c.query('COMMIT');
      return out;
    } catch (e) {
      await c.query('ROLLBACK').catch(() => undefined);
      throw e;
    }
  }
  async function mkHolder(institution: string): Promise<string> {
    const id = h.uid();
    await tx('owner', institution, (c) =>
      c.query(
        `INSERT INTO credential_holders (id, institution_id, full_name, external_id, email, photo_key, photo_sha256, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,now())`,
        [id, institution, SENTINEL_NAME, `${SENTINEL_EXT}-${id.slice(-4)}`, SENTINEL_EMAIL, `institutions/${institution}/holders/${id}/photo/${HEX}.jpg`, HEX],
      ),
    );
    return id;
  }
  async function mkCred(institution: string, holder: string, status: 'ACTIVE' | 'REVOKED'): Promise<string> {
    const t = institution === h.A.institutionId ? h.A : h.B;
    const id = h.uid();
    const num = `NUM-${id.slice(-6)}`;
    const payload = {
      schemaVersion: 'igaro.credential.v1',
      credentialId: id,
      credentialNumber: num,
      institutionId: institution,
      issuerKeyId: t.kid,
      credentialType: 'STUDENT_ID',
      holder: { fullName: SENTINEL_NAME, externalId: SENTINEL_EXT, photoSha256: HEX },
      attributes: {},
      issuedAt: '2026-12-01T00:00:00Z',
      expiresAt: null,
      salt: 'sentinel-salt',
    };
    const ev = (c: pg.Client, type: string) =>
      c.query(`INSERT INTO credential_events (id, institution_id, credential_id, type) VALUES ($1,$2,$3,$4)`, [h.uid(), institution, id, type]);
    await tx('owner', institution, (c) =>
      c.query(
        `INSERT INTO credentials (id, institution_id, holder_id, type_id, credential_number, status, payload, data_hash,
           issuer_kid, signature, issued_at, verification_token, holder_token_hash, updated_at)
         VALUES ($1,$2,$3,$4,$5,'DRAFT',$6,$7,$8,'sig','2026-12-01T00:00:00Z',$9,$10,now())`,
        [id, institution, holder, t.typeId, num, JSON.stringify(payload), HEX, t.kid, randomBytes(16).toString('base64url'), `ht-${num}`],
      ),
    );
    await tx('owner', institution, async (c) => {
      await ev(c, 'ISSUED');
      await c.query(`UPDATE credentials SET status = 'ACTIVE' WHERE id = $1`, [id]);
    });
    if (status === 'REVOKED') await revoke(institution, id);
    return id;
  }
  const revoke = (institution: string, id: string) =>
    tx('owner', institution, async (c) => {
      await c.query(`INSERT INTO credential_events (id, institution_id, credential_id, type) VALUES ($1,$2,$3,'REVOKED')`, [h.uid(), institution, id]);
      await c.query(`UPDATE credentials SET status = 'REVOKED' WHERE id = $1`, [id]);
    });
  /** What the API does in its erasure transaction (ERASED events, tombstones, holder cleared). The credentials must be REVOKED. */
  const erase = (institution: string, holder: string, creds: string[]) =>
    tx('app', institution, async (c) => {
      for (const id of creds) {
        const row = (
          await c.query(
            `SELECT payload, credential_number, data_hash, issuer_kid,
                    to_char(date_trunc('second', now()) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS at
               FROM credentials WHERE id = $1`,
            [id],
          )
        ).rows[0] as { payload: Record<string, unknown>; credential_number: string; data_hash: string; issuer_kid: string; at: string };
        const tombstone = {
          schemaVersion: 'igaro.credential.erased.v1',
          originalSchemaVersion: row.payload.schemaVersion,
          credentialId: id,
          credentialNumber: row.credential_number,
          institutionId: institution,
          issuerKeyId: row.issuer_kid,
          credentialType: row.payload.credentialType,
          issuedAt: row.payload.issuedAt,
          expiresAt: row.payload.expiresAt,
          dataHash: row.data_hash,
          erasedAt: row.at,
        };
        await c.query(
          `INSERT INTO credential_events (id, institution_id, credential_id, type, payload) VALUES ($1,$2,$3,'ERASED',$4)`,
          [h.uid(), institution, id, JSON.stringify({ dataHash: row.data_hash, tombstoneSha256: 'b'.repeat(64) })],
        );
        await c.query(`SELECT igaro_erase_credential_payload($1, $2::jsonb)`, [id, JSON.stringify(tombstone)]);
      }
      await c.query(
        `UPDATE credential_holders SET full_name = NULL, external_id = NULL, email = NULL, photo_key = NULL, photo_sha256 = NULL,
           group_id = NULL, archived_at = now(), erased_at = now() WHERE id = $1`,
        [holder],
      );
    });
  /** A holder with one credential that was erased, plus the stored objects of the holder and the credential. */
  async function erasedHolderWithObjects(institution = instA()): Promise<{ holder: string; cred: string; keys: string[] }> {
    const holder = await mkHolder(institution);
    const cred = await mkCred(institution, holder, 'REVOKED');
    const keys = await putObjects(institution, holder, cred);
    await erase(institution, holder, [cred]);
    return { holder, cred, keys };
  }
  async function putObjects(institution: string, holder: string, cred: string): Promise<string[]> {
    const k = cardStorageKeys(institution, cred);
    const keys = [`${holderStoragePrefix(institution, holder)}photo/${HEX}.jpg`, k.png, k.pdf, `${credentialStoragePrefix(institution, cred)}other.bin`];
    for (const key of keys) await storage.put(key, Buffer.from('x'), 'application/octet-stream');
    return keys;
  }
  const present = async (keys: string[]) => (await Promise.all(keys.map((k) => storage.get(k, 1000)))).filter((x) => x !== null).length;

  beforeAll(async () => {
    h = await createHarness('t109');
    pool = new pg.Pool({ connectionString: url, options: `-c search_path=${h.schema}`, max: 3 });
    admin = new pg.Client({ connectionString: url });
    await admin.connect();
    worker = await startWorker({
      databaseUrl: url as string,
      schema,
      logger,
      pollingIntervalSeconds: 0.5,
      mail: { transport: createTransport({ jsonTransport: true }), from: 'iGARO <no-reply@igaro.test>', webBaseUrl: 'https://app.igaro.test' },
      // The worker owns (and ends) its pool: a separate one for the direct calls above.
      erasureCleanup: { pool: new pg.Pool({ connectionString: url, options: `-c search_path=${h.schema}`, max: 2 }), storage, assumeRole: 'igaro_worker' },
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

  describe('erasure.cleanup (E6)', () => {
    it('deletes every object under the holder and credential prefixes and nothing else', async () => {
      const { holder, keys } = await erasedHolderWithObjects();
      const live = await mkHolder(instA());
      const liveCred = await mkCred(instA(), live, 'ACTIVE');
      const liveKeys = await putObjects(instA(), live, liveCred);
      const out = await runErasureCleanup(deps(), { institutionId: instA(), holderId: holder, credentialIds: [] });
      expect(out).toBe('cleaned');
      expect(await present(keys)).toBe(0);
      expect(await present(liveKeys)).toBe(liveKeys.length);
    });

    it('finds the credential prefixes in the database, not only in the job (a job with no ids still cleans the card)', async () => {
      const { holder, keys } = await erasedHolderWithObjects();
      await runErasureCleanup(deps(), { institutionId: instA(), holderId: holder, credentialIds: [] });
      expect(await present(keys)).toBe(0);
    });

    it('is idempotent: a second run succeeds and finds nothing', async () => {
      const { holder } = await erasedHolderWithObjects();
      const job = { institutionId: instA(), holderId: holder, credentialIds: [] };
      expect(await runErasureCleanup(deps(), job)).toBe('cleaned');
      expect(await runErasureCleanup(deps(), job)).toBe('cleaned');
    });

    it('deletes nothing for a holder that is not erased, and ignores a forged credential id', async () => {
      const live = await mkHolder(instA());
      const liveCred = await mkCred(instA(), live, 'ACTIVE');
      const liveKeys = await putObjects(instA(), live, liveCred);
      expect(await runErasureCleanup(deps(), { institutionId: instA(), holderId: live, credentialIds: [liveCred] })).toBe('skipped_not_erased');
      expect(await present(liveKeys)).toBe(liveKeys.length);
      // An erased holder's job that names a live credential of someone else must not touch it.
      const { holder } = await erasedHolderWithObjects();
      await runErasureCleanup(deps(), { institutionId: instA(), holderId: holder, credentialIds: [liveCred] });
      expect(await present(liveKeys)).toBe(liveKeys.length);
    });

    it('does not cross tenants: a job for institution B with a holder of A cleans nothing', async () => {
      const { holder, keys } = await erasedHolderWithObjects();
      expect(await runErasureCleanup(deps(), { institutionId: h.B.institutionId, holderId: holder, credentialIds: [] })).toBe('skipped_not_erased');
      expect(await present(keys)).toBe(keys.length);
    });

    it('fails (so pg-boss retries) when storage errors, and succeeds on the retry', async () => {
      const { holder, keys } = await erasedHolderWithObjects();
      let failures = 1;
      const flaky: WorkerObjectStorage = {
        get: (k, m) => storage.get(k, m),
        put: (k, b, c) => storage.put(k, b, c),
        list: (p) => storage.list(p),
        delete: (k) => (failures-- > 0 ? Promise.reject(new StorageError()) : storage.delete(k)),
      };
      const job = { institutionId: instA(), holderId: holder, credentialIds: [] };
      await expect(runErasureCleanup(deps(flaky), job)).rejects.toBeInstanceOf(StorageError);
      expect(await runErasureCleanup(deps(flaky), job)).toBe('cleaned');
      expect(await present(keys)).toBe(0);
    });

    it('fails when objects keep reappearing under the prefix', async () => {
      const { holder } = await erasedHolderWithObjects();
      const sticky: WorkerObjectStorage = {
        get: (k, m) => storage.get(k, m),
        put: (k, b, c) => storage.put(k, b, c),
        delete: () => Promise.resolve(),
        list: (p) => storage.list(p),
      };
      await expect(cleanupErasedHolder(deps(sticky), instA(), holder)).rejects.toBeInstanceOf(ErasureCleanupIncompleteError);
      // Leave the scratch storage clean for the other tests.
      await cleanupErasedHolder(deps(), instA(), holder);
    });

    it('logs ids and counts only: no name, email, external id, object key or photo hash', async () => {
      lines.length = 0;
      const { holder } = await erasedHolderWithObjects();
      await runErasureCleanup(deps(), { institutionId: instA(), holderId: holder, credentialIds: [] });
      const text = lines.join('\n');
      expect(text).toContain('erasure cleanup done');
      for (const s of [SENTINEL_NAME, SENTINEL_EMAIL, SENTINEL_EXT, HEX, 'institutions/', '.jpg', 'sentinel-salt']) expect(text).not.toContain(s);
    });
  });

  describe('daily sweep', () => {
    it('re-runs the cleanup for holders erased in the last 30 days, in every institution, and skips older ones', async () => {
      const a = await erasedHolderWithObjects(instA());
      const b = await erasedHolderWithObjects(h.B.institutionId);
      const second = await erasedHolderWithObjects(instA());
      const live = await mkHolder(instA());
      const liveCred = await mkCred(instA(), live, 'ACTIVE');
      const liveKeys = await putObjects(instA(), live, liveCred);
      const summary = await sweepErasedHolders(deps());
      expect(summary.failures).toBe(0);
      expect(summary.holders).toBeGreaterThanOrEqual(3);
      expect(await present(a.keys)).toBe(0);
      expect(await present(b.keys)).toBe(0);
      expect(await present(second.keys)).toBe(0);
      expect(await present(liveKeys)).toBe(liveKeys.length);

      // Past the 30-day window the holder is no longer swept.
      const late = await erasedHolderWithObjects(instA());
      const later = await sweepErasedHolders(deps(), () => new Date(Date.now() + 31 * 24 * 3600 * 1000));
      expect(later.holders).toBe(0);
      expect(await present(late.keys)).toBe(late.keys.length);
      await cleanupErasedHolder(deps(), instA(), late.holder);
    });

    it('counts a failing holder, keeps going, and reports it', async () => {
      const x = await erasedHolderWithObjects(instA());
      const y = await erasedHolderWithObjects(instA());
      const broken: WorkerObjectStorage = {
        get: (k, m) => storage.get(k, m),
        put: (k, b, c) => storage.put(k, b, c),
        delete: (k) => storage.delete(k),
        list: (p) => (p.includes(x.holder) ? Promise.reject(new StorageError()) : storage.list(p)),
      };
      const summary = await sweepErasedHolders(deps(broken));
      expect(summary.failures).toBe(1);
      expect(await present(y.keys)).toBe(0);
      expect(await present(x.keys)).toBe(x.keys.length);
      await cleanupErasedHolder(deps(), instA(), x.holder);
    });
  });

  describe('through pg-boss', () => {
    it('the API producer enqueues ids only (singleton per holder) and the worker removes the objects', async () => {
      const { holder, cred, keys } = await erasedHolderWithObjects();
      await producer.erasureCleanup.enqueue({ institutionId: instA(), holderId: holder, credentialIds: [cred] });
      await waitFor(async () => (await present(keys)) === 0);
      const rows = (await admin.query(`SELECT data, singleton_key FROM "${schema}".job WHERE name = $1 AND singleton_key = $2`, [ERASURE_CLEANUP_QUEUE, `erasure.cleanup:${holder}`])).rows as { data: Record<string, unknown> }[];
      for (const r of rows) expect(Object.keys(r.data).sort()).toEqual(['credentialIds', 'holderId', 'institutionId']);
    });
  });

  describe('card render for erased credentials (E8)', () => {
    let renders = 0;
    const fake: CardRenderer = {
      render: () => (renders++, Promise.resolve({ png: Buffer.from('PNG'), backPng: null, pdf: Buffer.from('PDF'), blockedRequests: 0, fit: { shrunk: 0, truncated: 0 } })),
    };
    const cardDeps = (renderer: CardRenderer) => ({
      pool,
      storage,
      renderer,
      verifyBaseUrl: 'https://verify.igaro.app',
      fonts: createFontLoader({ dir: '/nonexistent-card-fonts' }),
      logger,
      assumeRole: 'igaro_worker',
    });

    it('renders nothing and stores nothing for an erased credential', async () => {
      const { cred } = await erasedHolderWithObjects();
      await storage.delete(cardStorageKeys(instA(), cred).png);
      await storage.delete(cardStorageKeys(instA(), cred).pdf);
      renders = 0;
      expect(await runCardRender(cardDeps(fake), { institutionId: instA(), credentialId: cred })).toBe('skipped_erased');
      expect(renders).toBe(0);
      expect(await present([cardStorageKeys(instA(), cred).png, cardStorageKeys(instA(), cred).pdf])).toBe(0);
    });

    it('deletes what it wrote when the credential is erased while the card is being drawn', async () => {
      const holder = await mkHolder(instA());
      const cred = await mkCred(instA(), holder, 'ACTIVE');
      const keys = cardStorageKeys(instA(), cred);
      const erasing: CardRenderer = {
        render: async (req) => {
          // The erasure commits while Chrome is "drawing".
          await revoke(instA(), cred);
          await erase(instA(), holder, [cred]);
          return fake.render(req);
        },
      };
      lines.length = 0;
      expect(await runCardRender(cardDeps(erasing), { institutionId: instA(), credentialId: cred })).toBe('skipped_erased');
      expect(await present([keys.png, keys.pdf])).toBe(0);
      expect(lines.join('\n')).not.toContain(SENTINEL_NAME);
    });

    it('still renders a live credential and keeps its card', async () => {
      const holder = await mkHolder(instA());
      const cred = await mkCred(instA(), holder, 'ACTIVE');
      expect(await runCardRender(cardDeps(fake), { institutionId: instA(), credentialId: cred })).toBe('rendered');
      expect(await present([cardStorageKeys(instA(), cred).png, cardStorageKeys(instA(), cred).pdf])).toBe(2);
    });
  });

  describe('holder email for erased credentials (E8)', () => {
    const key = randomBytes(32);
    it('completes without sending, and without logging the address or the link', async () => {
      const { cred } = await erasedHolderWithObjects();
      const sent: unknown[] = [];
      lines.length = 0;
      const out = await runHolderDelivery(
        { pool, transport: { sendMail: (m: unknown) => (sent.push(m), Promise.resolve({})) } as never, from: 'x@igaro.test', webBaseUrl: 'https://app.igaro.test', key, logger, assumeRole: 'igaro_worker' },
        sealHolderDelivery({ institutionId: instA(), credentialId: cred, to: SENTINEL_EMAIL, holderToken: randomBytes(16).toString('base64url') }, key),
      );
      expect(out).toBe('skipped_erased');
      expect(sent).toHaveLength(0);
      expect(lines.join('\n')).not.toContain(SENTINEL_EMAIL);
    });

    it('still sends for a live credential', async () => {
      const holder = await mkHolder(instA());
      const cred = await mkCred(instA(), holder, 'ACTIVE');
      const sent: unknown[] = [];
      const out = await runHolderDelivery(
        { pool, transport: { sendMail: (m: unknown) => (sent.push(m), Promise.resolve({})) } as never, from: 'x@igaro.test', webBaseUrl: 'https://app.igaro.test', key, logger, assumeRole: 'igaro_worker' },
        sealHolderDelivery({ institutionId: instA(), credentialId: cred, to: 'live@example.test', holderToken: randomBytes(16).toString('base64url') }, key),
      );
      expect(out).toBe('sent');
      expect(sent).toHaveLength(1);
    });
  });
});
