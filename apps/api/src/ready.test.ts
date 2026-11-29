// GET /api/v1/ready (T-065, ADR 0047). Database cases need Postgres at DATABASE_URL and are skipped without it.
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from './app.js';
import { Db } from './db.js';

const url = process.env.DATABASE_URL;

describe('readiness', () => {
  let app: FastifyInstance | undefined;
  let db: Db | undefined;
  afterEach(async () => {
    await app?.close();
    await db?.close();
    app = undefined;
    db = undefined;
  });
  const ready = () => app!.inject({ method: 'GET', url: '/api/v1/ready' });

  it('is 503 without a database, and says only fixed words', async () => {
    app = await buildApp({ config: { logLevel: 'silent' } });
    const res = await ready();
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ status: 'unavailable', checks: { database: 'fail', queue: 'not_configured' } });
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it.skipIf(!url)('is 200 when the database answers and no queue is configured', async () => {
    db = new Db({ connectionString: url! });
    app = await buildApp({ config: { logLevel: 'silent' }, db });
    const res = await ready();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ready', checks: { database: 'ok', queue: 'not_configured' } });
  });

  it.skipIf(!url)('is 200 when database and queue answer, and needs no session', async () => {
    db = new Db({ connectionString: url! });
    let calls = 0;
    app = await buildApp({ config: { logLevel: 'silent' }, db, queueCheck: async () => void calls++ });
    const res = await ready();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ready', checks: { database: 'ok', queue: 'ok' } });
    expect(calls).toBe(1);
  });

  it.skipIf(!url)('is 503 when the queue is unreachable, and never echoes the error', async () => {
    db = new Db({ connectionString: url! });
    app = await buildApp({
      config: { logLevel: 'silent' },
      db,
      queueCheck: async () => {
        throw new Error('connect ECONNREFUSED postgres://igaro_app:s3cret@db:5432/igaro');
      },
    });
    const res = await ready();
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ status: 'unavailable', checks: { database: 'ok', queue: 'fail' } });
    expect(res.body).not.toMatch(/s3cret|ECONNREFUSED|postgres:/);
  });

  it.skipIf(!url)('is 503 when the queue check hangs (bounded by a timeout)', async () => {
    db = new Db({ connectionString: url! });
    app = await buildApp({ config: { logLevel: 'silent' }, db, queueCheck: () => new Promise<void>(() => undefined) });
    const started = Date.now();
    const res = await ready();
    expect(res.statusCode).toBe(503);
    expect(res.json().checks.queue).toBe('fail');
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it.skipIf(!url)('is 503 when the database is unreachable', async () => {
    db = new Db({ connectionString: 'postgresql://nobody:x@127.0.0.1:1/none', max: 1 });
    app = await buildApp({ config: { logLevel: 'silent' }, db });
    const res = await ready();
    expect(res.statusCode).toBe(503);
    expect(res.json().checks.database).toBe('fail');
    expect(res.body).not.toMatch(/nobody|127\.0\.0\.1/);
  });

  it.skipIf(!url)('concurrent requests share one probe', async () => {
    db = new Db({ connectionString: url! });
    let calls = 0;
    app = await buildApp({
      config: { logLevel: 'silent' },
      db,
      queueCheck: async () => {
        calls++;
        await new Promise((r) => setTimeout(r, 50));
      },
    });
    const all = await Promise.all([ready(), ready(), ready()]);
    expect(all.every((r) => r.statusCode === 200)).toBe(true);
    expect(calls).toBe(1);
  });
});
