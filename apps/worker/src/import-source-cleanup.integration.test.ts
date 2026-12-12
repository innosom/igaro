// Import source cleanup (T-111, ADR 0069 amendment 8): real Postgres (igaro_worker role with RLS) and in-memory storage.
// Skipped without DATABASE_URL. Test values only.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { createHarness, hasDatabase, type Harness } from '@igaro/db/testing';
import { MemoryWorkerStorage } from './card-storage.js';
import { cleanupErasedHolder } from './erasure-cleanup.js';
import { importStorageKeys } from './import-batch-job.js';
import { createLogger } from './logger.js';
import { deleteImportSources, sweepImportSources } from './import-source-cleanup.js';

const url = process.env.DATABASE_URL;
const HEX = 'a'.repeat(64);
const SENTINEL = 'Sentinel Importee';

describe.skipIf(!hasDatabase)('import source cleanup (needs Postgres at DATABASE_URL)', () => {
  let h: Harness;
  let pool: pg.Pool;
  const lines: string[] = [];
  const logger = createLogger('debug', { write: (s: string) => void lines.push(s) });
  const storage = new MemoryWorkerStorage();
  const deps = () => ({ pool, storage, logger, assumeRole: 'igaro_worker' });
  const A = () => h.A.institutionId;

  async function owner<T>(institution: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = h.owner;
    await c.query('BEGIN');
    try {
      await c.query(`SELECT set_config('app.institution_id', $1, true)`, [institution]);
      await c.query(`SELECT set_config('app.is_platform_admin', 'true', true)`);
      const out = await fn(c);
      await c.query('COMMIT');
      return out;
    } catch (e) {
      await c.query('ROLLBACK').catch(() => undefined);
      throw e;
    }
  }

  /** A batch with source objects in storage and source_key set. */
  async function mkBatch(institution: string, status: string, ageDays = 0): Promise<{ id: string; keys: string[] }> {
    const id = h.uid();
    const k = importStorageKeys(institution, id);
    await owner(institution, (c) =>
      c.query(
        `INSERT INTO import_batches (id, institution_id, filename, source_key, status, created_at)
         VALUES ($1,$2,'x.csv',$3,$4::import_batch_status, now() - ($5 || ' days')::interval)`,
        [id, institution, k.csv, status, String(ageDays)],
      ),
    );
    for (const key of [k.csv, k.photos]) await storage.put(key, Buffer.from(SENTINEL), 'application/octet-stream');
    return { id, keys: [k.csv, k.photos] };
  }
  const present = async (keys: string[]) => (await Promise.all(keys.map((k) => storage.get(k, 1000)))).filter((x) => x !== null).length;
  const sourceKey = async (id: string) =>
    (await owner(A(), (c) => c.query(`SELECT source_key FROM import_batches WHERE id = $1`, [id]))).rows[0].source_key as string | null;

  beforeAll(async () => {
    h = await createHarness('t111');
    pool = new pg.Pool({ connectionString: url, options: `-c search_path=${h.schema}`, max: 3 });
  }, 90000);
  afterAll(async () => {
    await pool?.end().catch(() => undefined);
    await h?.close();
  }, 60000);

  it('deletes the objects of one batch, clears source_key and touches no other batch', async () => {
    const a = await mkBatch(A(), 'COMPLETED');
    const b = await mkBatch(A(), 'PROCESSING');
    expect(await deleteImportSources(deps(), A(), a.id)).toBe(2);
    expect(await present(a.keys)).toBe(0);
    expect(await sourceKey(a.id)).toBeNull();
    expect(await present(b.keys)).toBe(2);
    expect(await sourceKey(b.id)).not.toBeNull();
    await deleteImportSources(deps(), A(), b.id);
    // idempotent
    expect(await deleteImportSources(deps(), A(), a.id)).toBe(0);
  });

  it('daily sweep removes finished batches and batches older than 7 days, keeps running young ones', async () => {
    const done = await mkBatch(A(), 'COMPLETED');
    const failed = await mkBatch(h.B.institutionId, 'FAILED');
    const old = await mkBatch(A(), 'PROCESSING', 8);
    const young = await mkBatch(A(), 'PROCESSING', 1);
    lines.length = 0;
    const s = await sweepImportSources(deps());
    expect(s.failures).toBe(0);
    for (const b of [done, failed, old]) expect(await present(b.keys)).toBe(0);
    expect(await sourceKey(done.id)).toBeNull();
    expect(await sourceKey(old.id)).toBeNull();
    expect(await present(young.keys)).toBe(2);
    const text = lines.join('\n');
    expect(text).not.toContain('institutions/');
    expect(text).not.toContain(SENTINEL);
    await deleteImportSources(deps(), A(), young.id);
  });

  it('holder erasure cleanup deletes the sources of every batch that contained the holder, not other batches', async () => {
    const holder = h.uid();
    const cred = h.uid();
    const num = `NUM-${cred.slice(-6)}`;
    const mine = await mkBatch(A(), 'PROCESSING');
    const other = await mkBatch(A(), 'PROCESSING');
    await owner(A(), async (c) => {
      await c.query(
        `INSERT INTO credential_holders (id, institution_id, full_name, external_id, updated_at) VALUES ($1,$2,$3,'EXT-1',now())`,
        [holder, A(), SENTINEL],
      );
      await c.query(
        `INSERT INTO credentials (id, institution_id, holder_id, type_id, credential_number, status, payload, data_hash,
           issuer_kid, signature, issued_at, verification_token, holder_token_hash, updated_at)
         VALUES ($1,$2,$3,$4,$5,'DRAFT','{"schemaVersion":"igaro.credential.v1","credentialType":"STUDENT_ID","issuedAt":"2026-12-01T00:00:00Z","expiresAt":null}',$6,$7,'sig','2026-12-01T00:00:00Z',$8,$9,now())`,
        [cred, A(), holder, h.A.typeId, num, HEX, h.A.kid, randomBytes(16).toString('base64url'), `ht-${num}`],
      );
      await c.query(
        `INSERT INTO import_rows (id, institution_id, batch_id, row_number, status, data, credential_id) VALUES ($1,$2,$3,1,'IMPORTED','{}',$4)`,
        [h.uid(), A(), mine.id, cred],
      );
    });
    // Not erased yet: nothing is deleted.
    expect(await cleanupErasedHolder(deps(), A(), holder)).toBe('skipped_not_erased');
    expect(await present(mine.keys)).toBe(2);
    // Erase the holder row the way the cleanup checks it (the credential tombstone path is covered in erasure-cleanup tests).
    await owner(A(), async (c) => {
      await c.query(`INSERT INTO credential_events (id, institution_id, credential_id, type) VALUES ($1,$2,$3,'ISSUED')`, [h.uid(), A(), cred]);
      await c.query(`UPDATE credentials SET status = 'ACTIVE' WHERE id = $1`, [cred]);
    });
    await owner(A(), async (c) => {
      await c.query(`INSERT INTO credential_events (id, institution_id, credential_id, type) VALUES ($1,$2,$3,'REVOKED')`, [h.uid(), A(), cred]);
      await c.query(`UPDATE credentials SET status = 'REVOKED' WHERE id = $1`, [cred]);
    });
    await owner(A(), async (c) => {
      const row = (await c.query(`SELECT to_char(date_trunc('second', now()) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"') AS at FROM credentials WHERE id=$1`, [cred])).rows[0] as { at: string };
      const tomb = {
        schemaVersion: 'igaro.credential.erased.v1', originalSchemaVersion: 'igaro.credential.v1', credentialId: cred, credentialNumber: num,
        institutionId: A(), issuerKeyId: h.A.kid, credentialType: 'STUDENT_ID', issuedAt: '2026-12-01T00:00:00Z', expiresAt: null, dataHash: HEX, erasedAt: row.at,
      };
      await c.query(`INSERT INTO credential_events (id, institution_id, credential_id, type, payload) VALUES ($1,$2,$3,'ERASED',$4)`, [h.uid(), A(), cred, JSON.stringify({ dataHash: HEX, tombstoneSha256: 'b'.repeat(64) })]);
      await c.query(`SELECT igaro_erase_credential_payload($1, $2::jsonb)`, [cred, JSON.stringify(tomb)]);
      await c.query(`UPDATE credential_holders SET full_name = NULL, external_id = NULL, email = NULL, photo_key = NULL, photo_sha256 = NULL, group_id = NULL, archived_at = now(), erased_at = now() WHERE id = $1`, [holder]);
    });
    expect(await cleanupErasedHolder(deps(), A(), holder)).toBe('cleaned');
    expect(await present(mine.keys)).toBe(0);
    expect(await sourceKey(mine.id)).toBeNull();
    expect(await present(other.keys)).toBe(2);
    await deleteImportSources(deps(), A(), other.id);
    // A full scan of storage finds no trace of the sentinel.
    for (const [, o] of storage.objects) expect(o.body.toString()).not.toContain(SENTINEL);
  });

  it('igaro_worker has no more rights than it needs: no import_rows data, no batch filename, no INSERT/DELETE', async () => {
    const attempt = async (sql: string) => {
      await h.owner.query('BEGIN');
      try {
        await h.owner.query(`SET LOCAL ROLE igaro_worker`);
        await h.owner.query(`SELECT set_config('app.institution_id', $1, true)`, [A()]);
        await h.owner.query(sql);
        return undefined;
      } catch (e) {
        return (e as { code?: string }).code;
      } finally {
        await h.owner.query('ROLLBACK');
      }
    };
    expect(await attempt(`SELECT data FROM import_rows`)).toBe('42501');
    expect(await attempt(`SELECT filename FROM import_batches`)).toBe('42501');
    expect(await attempt(`DELETE FROM import_batches`)).toBe('42501');
    expect(await attempt(`UPDATE import_batches SET status = 'FAILED'`)).toBe('42501');
    expect(await attempt(`SELECT source_key FROM import_batches`)).toBeUndefined();
  });
});
