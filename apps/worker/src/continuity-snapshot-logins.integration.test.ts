// T-135: a FINAL status list is made through the production-style logins. The compose file gives the worker a real
// igaro_continuity login (CONTINUITY_DATABASE_URL) next to its own igaro_worker login: here both are real logins (ALTER ROLE ...
// LOGIN PASSWORD), not SET LOCAL ROLE. Postgres at $DATABASE_URL; skipped without it. Test passwords only; the roles are put
// back to NOLOGIN afterwards.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { generateSigningKey, parseMasterKey } from '@igaro/core';
import { createHarness, hasDatabase, type Harness } from '@igaro/db/testing';
import { headSignerFromEnvelope } from './audit-head.js';
import { MemoryWorkerStorage } from './card-storage.js';
import { enqueueSnapshots, parseEnqueueArgs } from './continuity-snapshot-enqueue.js';
import { runContinuitySnapshot, type ContinuitySnapshotDeps } from './continuity-snapshot.js';
import { createLogger } from './logger.js';
import { CalendarTimestamper, type FetchLike } from './ots.js';

const CAL = 'https://cal.test';
const varuint = (n: number) => Buffer.from([n]);
const varbytes = (b: Buffer) => Buffer.concat([varuint(b.length), b]);
const receipt = Buffer.concat([
  Buffer.from([0xf0]),
  varbytes(Buffer.from('nonce')),
  Buffer.from([0x08, 0x00]),
  Buffer.from('83dfe30d2ef90c8e', 'hex'),
  varbytes(varbytes(Buffer.from(CAL))),
]);
const fetchStub: FetchLike = async (_u, init) => ({
  status: init?.method === 'POST' ? 200 : 404,
  ok: init?.method === 'POST',
  arrayBuffer: async () => receipt.buffer.slice(receipt.byteOffset, receipt.byteOffset + receipt.length) as ArrayBuffer,
});

describe.skipIf(!hasDatabase)('FINAL status list through real igaro_worker and igaro_continuity logins (T-135)', () => {
  let h: Harness;
  let workerPool: pg.Pool;
  let contPool: pg.Pool;
  const pw = { worker: randomBytes(18).toString('hex'), cont: randomBytes(18).toString('hex') };
  const master = randomBytes(32).toString('base64');
  const wrap = randomBytes(32).toString('base64');
  const head = generateSigningKey(parseMasterKey(wrap));
  const lines: string[] = [];
  const logger = createLogger('debug', { write: (s: string) => void lines.push(s) });
  const storage = new MemoryWorkerStorage();
  const A = 'dddddddd-dddd-4ddd-8ddd-00000000000a';
  const B = 'dddddddd-dddd-4ddd-8ddd-00000000000b';

  const loginUrl = (user: string, password: string): string => {
    const u = new URL(process.env.DATABASE_URL as string);
    u.username = user;
    u.password = password;
    return u.toString();
  };
  const deps = (pool: pg.Pool): ContinuitySnapshotDeps => ({
    pool,
    signer: headSignerFromEnvelope(head.encryptedPrivateKey, wrap, head.kid),
    timestamper: new CalendarTimestamper({ calendars: [CAL], fetch: fetchStub }),
    storage,
    logger,
    // no assumeRole: the connection's own login decides
  });

  beforeAll(async () => {
    h = await createHarness('t135');
    const key = generateSigningKey(parseMasterKey(master));
    for (const [id, slug, n] of [[A, 'login-a', 1], [B, 'login-b', 2]] as const) {
      await h.owner.query('BEGIN');
      await h.owner.query(`SELECT set_config('app.is_platform_admin','true',true)`);
      await h.owner.query(`SELECT set_config('app.institution_id',$1,true)`, [id]);
      await h.owner.query(`INSERT INTO institutions (id, name, slug, updated_at) VALUES ($1,$2,$3,now())`, [id, `Login Test ${n}`, slug]);
      await h.owner.query(
        `INSERT INTO institution_keys (id, institution_id, kid, public_key, encrypted_private_key) VALUES ($1,$2,$3,$4,$5)`,
        [`dddddddd-dddd-4ddd-8ddd-00000000010${n}`, id, `${key.kid}-${n}`, key.publicKey, key.encryptedPrivateKey],
      );
      await h.owner.query('COMMIT');
    }
    await h.owner.query(`GRANT USAGE ON SCHEMA "${h.schema}" TO igaro_worker, igaro_continuity`);
    await h.owner.query(`ALTER ROLE igaro_worker WITH LOGIN PASSWORD '${pw.worker}'`);
    await h.owner.query(`ALTER ROLE igaro_continuity WITH LOGIN PASSWORD '${pw.cont}'`);
    const opts = `-c search_path=${h.schema}`;
    workerPool = new pg.Pool({ connectionString: loginUrl('igaro_worker', pw.worker), options: opts, max: 2 });
    contPool = new pg.Pool({ connectionString: loginUrl('igaro_continuity', pw.cont), options: opts, max: 2 });
  }, 60000);

  afterAll(async () => {
    await workerPool?.end();
    await contPool?.end();
    if (h) {
      await h.owner.query(`ALTER ROLE igaro_worker WITH NOLOGIN PASSWORD NULL`).catch(() => undefined);
      await h.owner.query(`ALTER ROLE igaro_continuity WITH NOLOGIN PASSWORD NULL`).catch(() => undefined);
    }
    await h?.close();
  });

  it('the worker login is refused a FINAL list (NOT_FINAL_ROLE) and nothing is written; the continuity login makes it', async () => {
    const refusedJob = { institutionId: A, reason: 'INSTITUTION_EXIT', snapshotId: h.uid() };
    await expect(runContinuitySnapshot(deps(workerPool), refusedJob)).rejects.toMatchObject({ code: 'NOT_FINAL_ROLE' });
    expect((await h.owner.query(`SELECT 1 FROM continuity_snapshots WHERE institution_id = $1`, [A])).rowCount).toBe(0);

    const j = { institutionId: A, reason: 'INSTITUTION_EXIT', snapshotId: h.uid() };
    const r = await runContinuitySnapshot(deps(contPool), j);
    expect(r.outcome).toBe('created');
    const row = (await h.owner.query(`SELECT final, reason, snapshot_sha256 FROM continuity_snapshots WHERE institution_id = $1`, [A])).rows[0];
    expect(row).toMatchObject({ final: true, reason: 'INSTITUTION_EXIT', snapshot_sha256: r.snapshotSha256 });
  });

  it('the ops command, as the worker login, enqueues and the register is readable to follow the result', async () => {
    const sent: { name: string; data: Record<string, unknown> }[] = [];
    const sender = {
      send: async (name: string, data: object) => {
        sent.push({ name, data: data as Record<string, unknown> });
        return `job-${sent.length}`;
      },
    };
    const res = await enqueueSnapshots({ pool: workerPool, sender }, parseEnqueueArgs(['--institution', 'login-b', '--reason', 'INSTITUTION_EXIT', '--wait']));
    expect(res).toMatchObject([{ slug: 'login-b', outcome: 'enqueued' }]);
    // A (final exists) is refused when named, skipped under --all.
    const named = await enqueueSnapshots({ pool: workerPool, sender }, parseEnqueueArgs(['--institution', 'login-a', '--reason', 'INSTITUTION_EXIT']));
    expect(named[0]).toMatchObject({ outcome: 'refused_final_exists' });
    // The worker login can read the register row that --wait reports on (SHA-256 only).
    const c = await workerPool.connect();
    try {
      await c.query('BEGIN READ ONLY');
      await c.query(`SELECT set_config('app.is_platform_admin', 'true', true)`);
      const r = await c.query(`SELECT snapshot_sha256 FROM continuity_snapshots WHERE institution_id = $1 AND final`, [A]);
      await c.query('COMMIT');
      expect(r.rows[0].snapshot_sha256).toMatch(/^[0-9a-f]{64}$/);
    } finally {
      c.release();
    }
  });

  it('nothing secret reaches the logs', () => {
    const all = lines.join('\n');
    for (const secret of [pw.worker, pw.cont, master, wrap, head.encryptedPrivateKey]) expect(all).not.toContain(secret);
  });
});
