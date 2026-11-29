// GET /api/v1/ready (T-065, ADR 0047): readiness for an external uptime monitor. 200 when the database and the job queue
// answer, 503 otherwise. Unauthenticated, so the body is fixed words only: no host, URL, version, error text or secret.
// /health stays a pure liveness probe (the process is up) and is what the container healthcheck uses.
import type { FastifyInstance } from 'fastify';
import type { Db } from './db.js';

const CHECK_TIMEOUT_MS = 2000;

type CheckResult = 'ok' | 'fail' | 'not_configured';

async function probe(fn: () => Promise<unknown>): Promise<'ok' | 'fail'> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      fn(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), CHECK_TIMEOUT_MS);
      }),
    ]);
    return 'ok';
  } catch {
    return 'fail';
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function registerReady(app: FastifyInstance, db: Db | undefined, queueCheck: (() => Promise<void>) | undefined): void {
  // Concurrent requests share one probe, so a monitor (or a flood) cannot multiply database round trips.
  let inFlight: Promise<{ database: CheckResult; queue: CheckResult }> | undefined;
  const run = () =>
    (inFlight ??= (async () => {
      try {
        const [database, queue] = await Promise.all([
          db ? probe(() => db.pool.query('SELECT 1')) : Promise.resolve<CheckResult>('fail'),
          queueCheck ? probe(queueCheck) : Promise.resolve<CheckResult>('not_configured'),
        ]);
        return { database, queue };
      } finally {
        inFlight = undefined;
      }
    })());

  app.get('/ready', async (_req, reply) => {
    void reply.header('Cache-Control', 'no-store');
    const checks = await run();
    const ready = checks.database === 'ok' && checks.queue !== 'fail';
    return reply.status(ready ? 200 : 503).send({ status: ready ? 'ready' : 'unavailable', checks });
  });
}
