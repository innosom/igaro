// `pnpm --filter @igaro/worker continuity-snapshot ...` and `node apps/worker/dist/continuity-snapshot-cli.js ...`
// (called by deploy/continuity-snapshot.sh). With `--resign` it re-signs existing FINAL lists under the current platform key
// (T-132). Otherwise it enqueues continuity.snapshot jobs (T-122, ADR 0075 D8); the running worker makes
// the snapshots. Reads WORKER_DATABASE_URL (required), PGBOSS_SCHEMA, PGBOSS_SCHEMA_MODE. Prints no URLs, no keys.
import { runResignCli } from './continuity-resign-cli.js';
import { PgBoss } from 'pg-boss';
import pg from 'pg';
import { CONTINUITY_SNAPSHOT_QUEUE, CONTINUITY_SNAPSHOT_QUEUE_OPTIONS } from './continuity-snapshot-job.js';
import { enqueueSnapshots, parseEnqueueArgs, UsageError, USAGE } from './continuity-snapshot-enqueue.js';
import { checkFinalPrerequisites, formatWaitOutcome, waitExitCode, waitForSnapshots } from './continuity-snapshot-wait.js';
import { externalSchemaOptions, parsePgbossSchemaMode } from './pgboss-mode.js';

// Re-sign mode (T-132, ADR 0085 decision 3; continuity-resign.ts): no pg-boss, no job. Needs the worker login, the NEW head key
// and storage. `--previous-signer <kid>` names the leaked key that signed the existing lists.
if (process.argv.slice(2).includes('--resign')) {
  process.exit(await runResignCli(process.argv.slice(2), process.env));
}

let args;
try {
  args = parseEnqueueArgs(process.argv.slice(2));
} catch (err) {
  console.error(`continuity-snapshot: ${err instanceof UsageError ? err.message : 'invalid arguments'}\n\n${USAGE}`);
  process.exit(2);
}

// T-135: a FINAL list the worker would refuse later is refused now, before anything is queued (exit 1, plain message).
if (args.reason !== 'DRILL') {
  const problem = checkFinalPrerequisites(process.env);
  if (problem) {
    console.error(`continuity-snapshot: ${problem}`);
    process.exit(1);
  }
}

// Only the worker login: it is the one the job-table guard lets enqueue continuity.snapshot (the API login is refused).
const url = process.env.WORKER_DATABASE_URL;
if (!url) {
  console.error('continuity-snapshot: WORKER_DATABASE_URL (the igaro_worker login) is required');
  process.exit(1);
}
const nodeEnv = process.env.NODE_ENV ?? 'development';
const schema = process.env.PGBOSS_SCHEMA || 'pgboss';
if (!/^[a-z_][a-z0-9_]{0,62}$/.test(schema)) {
  console.error('continuity-snapshot: PGBOSS_SCHEMA must be a simple lower-case identifier');
  process.exit(1);
}
let mode;
try {
  mode = parsePgbossSchemaMode(process.env.PGBOSS_SCHEMA_MODE, nodeEnv);
} catch {
  console.error('continuity-snapshot: PGBOSS_SCHEMA_MODE must be auto or external');
  process.exit(1);
}

const pool = new pg.Pool({ connectionString: url, max: 1 });
// Producer only: no maintenance, no scheduling (the worker owns those).
const boss = new PgBoss({
  connectionString: url,
  schema,
  ...externalSchemaOptions(mode),
  supervise: false,
  schedule: false,
  ...(mode === 'external' ? { registerInstance: false } : {}),
  max: 2,
});
boss.on('error', (err: Error & { code?: string }) => console.error(JSON.stringify({ msg: 'pg-boss error', code: err.code })));

let exitCode = 0;
try {
  await boss.start();
  if (mode === 'auto') await boss.createQueue(CONTINUITY_SNAPSHOT_QUEUE, CONTINUITY_SNAPSHOT_QUEUE_OPTIONS);
  const results = await enqueueSnapshots({ pool, sender: boss }, args);
  for (const r of results) {
    console.log(`${r.slug}: ${r.outcome}${r.snapshotId ? ` snapshot=${r.snapshotId}` : ''}${r.jobId ? ` job=${r.jobId}` : ''}`);
    if (r.outcome === 'not_found' || r.outcome === 'refused_final_exists') exitCode = 1;
  }
  if (results.length === 0) {
    console.error('continuity-snapshot: no institutions');
    exitCode = 1;
  } else if (args.wait) {
    // T-135: follow every job; the exit code is 0 only when every list was created or correctly skipped.
    const isFinal = args.reason !== 'DRILL';
    const outcomes = await waitForSnapshots(
      {
        async getJob(jobId) {
          const j = await boss.getJobById(CONTINUITY_SNAPSHOT_QUEUE, jobId);
          return j ? { state: j.state, output: j.output } : null;
        },
        async getSnapshotSha(institutionId, snapshotId, final) {
          const c = await pool.connect();
          try {
            await c.query('BEGIN READ ONLY');
            await c.query(`SELECT set_config('app.is_platform_admin', 'true', true)`);
            const r = final
              ? await c.query<{ snapshot_sha256: string }>('SELECT snapshot_sha256 FROM continuity_snapshots WHERE institution_id = $1 AND final', [institutionId])
              : await c.query<{ snapshot_sha256: string }>('SELECT snapshot_sha256 FROM continuity_snapshots WHERE id = $1 AND institution_id = $2', [snapshotId, institutionId]);
            await c.query('COMMIT');
            return r.rows[0]?.snapshot_sha256 ?? null;
          } catch (e) {
            await c.query('ROLLBACK').catch(() => undefined);
            throw e;
          } finally {
            c.release();
          }
        },
        sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
        now: () => Date.now(),
      },
      results,
      isFinal,
      args.waitSeconds,
    );
    for (const o of outcomes) console.log(formatWaitOutcome(o));
    exitCode = waitExitCode(outcomes);
  }
} catch (err) {
  // Error text could echo connection details: print the class and code only.
  const e = err as { name?: string; code?: string };
  console.error(`continuity-snapshot failed (${e.name ?? 'Error'}${e.code ? ` ${e.code}` : ''})`);
  exitCode = 1;
} finally {
  await boss.stop({ graceful: true, timeout: 5000 }).catch(() => undefined);
  await pool.end().catch(() => undefined);
}
process.exit(exitCode);
