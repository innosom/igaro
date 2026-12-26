// T-139 (ADR 0088): the worker's exclusive exit-lock key must be the key the API takes shared. The API test
// (apps/api/src/exit-lock.test.ts) pins the same literal text and the same SQL formula, so the two cannot drift apart unseen.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { exitLockKey } from './continuity-snapshot.js';

const url = process.env.DATABASE_URL;

describe('exit lock key text', () => {
  it('is the documented text, lower-case whatever the input case', () => {
    expect(exitLockKey('0F0E0D0C-1111-4222-8333-444455556666')).toBe('igaro.exit:0f0e0d0c-1111-4222-8333-444455556666');
  });
});

describe.skipIf(!url)('exit lock key in Postgres (needs Postgres)', () => {
  let c: pg.Client;
  beforeAll(async () => {
    c = new pg.Client({ connectionString: url });
    await c.connect();
  });
  afterAll(async () => {
    await c?.end();
  });

  it('the worker key hashes to the lock the API takes (tenant formula and explicit-id formula)', async () => {
    const id = randomUUID();
    const r = await c.query<{ a: boolean; b: boolean }>(
      `SELECT hashtextextended($1, 0) = hashtextextended('igaro.exit:' || $2::uuid::text, 0) AS a,
              hashtextextended($1, 0) = hashtextextended('igaro.exit:' || $3, 0) AS b`,
      [exitLockKey(id.toUpperCase()), id, id],
    );
    expect(r.rows[0]).toEqual({ a: true, b: true });
  });

  it('the worker key takes the advisory lock with that 64-bit key (pg_locks)', async () => {
    const id = randomUUID();
    await c.query('BEGIN');
    try {
      await c.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [exitLockKey(id)]);
      const r = await c.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM pg_locks
          WHERE locktype = 'advisory' AND pid = pg_backend_pid() AND granted AND mode = 'ExclusiveLock'
            AND ((classid::bigint << 32) | objid::bigint) = hashtextextended('igaro.exit:' || $1::uuid::text, 0)`,
        [id],
      );
      expect(r.rows[0]?.n).toBe('1');
    } finally {
      await c.query('ROLLBACK');
    }
  });
});
