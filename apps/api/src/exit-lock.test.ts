// T-139 (ADR 0088): the shared exit lock is taken by Platform Admin writes the FINAL list contains (institution status and
// name), with an explicit institution id, and its key equals the key the worker locks EXCLUSIVE. Needs Postgres (DATABASE_URL).
import { randomBytes, randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { Db } from './db.js';
import { InstitutionService } from './institutions.js';
import type { AccountService } from './account.js';
import { exitLockKey, lockExitShared } from './institution-guard.js';

const url = process.env.DATABASE_URL;
const migrationsDir = new URL('../../../packages/db/prisma/migrations/', import.meta.url);

describe('exit lock key text', () => {
  it('is the documented text, lower-case whatever the input case', () => {
    const id = '0F0E0D0C-1111-4222-8333-444455556666';
    expect(exitLockKey(id)).toBe('igaro.exit:0f0e0d0c-1111-4222-8333-444455556666');
  });
});

describe.skipIf(!url)('exit lock (needs Postgres)', () => {
  const schema = `t139_${randomBytes(4).toString('hex')}`;
  let owner: pg.Client;
  let other: pg.Client;
  let db: Db;
  let svc: InstitutionService;
  const INST = randomUUID();
  const PA = { kind: 'platform', userId: randomUUID() } as const;

  /** Advisory locks of this backend whose 64-bit key equals hashtextextended(text, 0), by mode and granted flag. */
  const heldWithKey = (c: pg.PoolClient | pg.Client, text: string) =>
    c.query<{ mode: string; granted: boolean }>(
      `SELECT mode, granted FROM pg_locks
        WHERE locktype = 'advisory' AND pid = pg_backend_pid()
          AND ((classid::bigint << 32) | objid::bigint) = hashtextextended($1, 0)`,
      [text],
    );

  beforeAll(async () => {
    owner = new pg.Client({ connectionString: url });
    await owner.connect();
    await owner.query(`CREATE SCHEMA "${schema}"`);
    await owner.query(`SET search_path TO "${schema}"`);
    const dirs = readdirSync(migrationsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();
    for (const d of dirs) await owner.query(readFileSync(new URL(`${d}/migration.sql`, migrationsDir), 'utf8'));
    await owner.query(`GRANT USAGE ON SCHEMA "${schema}" TO igaro_app`);
    await owner.query('BEGIN');
    await owner.query(`SELECT set_config('app.is_platform_admin','true',true)`);
    await owner.query(`INSERT INTO institutions (id, name, slug, updated_at) VALUES ($1,'Exit Lock U','exit-lock-u',now())`, [INST]);
    await owner.query('COMMIT');
    other = new pg.Client({ connectionString: url });
    await other.connect();
    await other.query(`SET search_path TO "${schema}"`);
    db = new Db({ connectionString: url!, max: 4, poolConfig: { options: `-c search_path=${schema} -c role=igaro_app` } });
    svc = new InstitutionService(db, {} as AccountService, { masterKey: undefined });
  });

  afterAll(async () => {
    await other?.end();
    await db?.close?.();
    if (owner) {
      await owner.query(`DROP SCHEMA "${schema}" CASCADE`);
      await owner.end();
    }
  });

  it('the key text hashes to the same lock as the SQL formula the worker used', async () => {
    const r = await owner.query<{ same: boolean }>(
      `SELECT hashtextextended($1, 0) = hashtextextended('igaro.exit:' || $2::uuid::text, 0) AS same`,
      [exitLockKey(INST.toUpperCase()), INST],
    );
    expect(r.rows[0]?.same).toBe(true);
  });

  it('tenant path and platform path (explicit id, any case) take the same SHARED key', async () => {
    const key = exitLockKey(INST);
    await db.withTenant({ kind: 'tenant', userId: randomUUID(), institutionId: INST }, async (c) => {
      await lockExitShared(c);
      const r = await heldWithKey(c, key);
      expect(r.rows).toEqual([{ mode: 'ShareLock', granted: true }]);
    });
    await db.withTenant(PA, async (c) => {
      await lockExitShared(c, INST.toUpperCase());
      const r = await heldWithKey(c, key);
      expect(r.rows).toEqual([{ mode: 'ShareLock', granted: true }]);
    });
  });

  it('setStatus and rename wait for an exclusive holder (the worker FINAL insert) and then proceed', async () => {
    for (const run of [
      () => svc.setStatus(PA, INST, 'SUSPENDED', 'test'),
      () => svc.rename(PA, INST, 'Exit Lock Renamed'),
    ]) {
      await other.query('BEGIN');
      await other.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [exitLockKey(INST)]);
      let done = false;
      const p = run().then((v) => {
        done = true;
        return v;
      });
      // The writer must show up as a waiting request on the same key.
      let waiting = 0;
      for (let i = 0; i < 50 && waiting === 0; i++) {
        await new Promise((r) => setTimeout(r, 50));
        const w = await owner.query<{ n: string }>(
          `SELECT count(*)::text AS n FROM pg_locks
            WHERE locktype = 'advisory' AND NOT granted AND ((classid::bigint << 32) | objid::bigint) = hashtextextended($1, 0)`,
          [exitLockKey(INST)],
        );
        waiting = Number(w.rows[0]?.n);
      }
      expect(waiting).toBe(1);
      expect(done).toBe(false);
      await other.query('COMMIT');
      await p;
      expect(done).toBe(true);
    }
    const r = await owner.query(`SELECT status::text AS s, name FROM institutions WHERE id = $1`, [INST]);
    expect(r.rows[0]).toEqual({ s: 'SUSPENDED', name: 'Exit Lock Renamed' });
  });
});
