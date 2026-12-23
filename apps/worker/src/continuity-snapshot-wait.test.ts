// T-135: the ops command refuses a FINAL list that cannot be made before queueing, and `--wait` reports every outcome.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseEnqueueArgs, type EnqueueResult } from './continuity-snapshot-enqueue.js';
import {
  checkFinalPrerequisites,
  formatWaitOutcome,
  waitExitCode,
  waitForSnapshots,
  type JobView,
  type WaitDeps,
} from './continuity-snapshot-wait.js';

const SHA = 'a'.repeat(64);
const PROD = {
  NODE_ENV: 'production',
  WORKER_DATABASE_URL: 'postgresql://igaro_worker:w@postgres:5432/igaro',
  CONTINUITY_DATABASE_URL: 'postgresql://igaro_continuity:c@postgres:5432/igaro',
};

describe('checkFinalPrerequisites (refuse before enqueueing)', () => {
  it('accepts the production-style configuration (public calendars by default)', () => {
    expect(checkFinalPrerequisites(PROD)).toBeNull();
  });
  it('refuses when the continuity login is not configured, and says what to set', () => {
    const { CONTINUITY_DATABASE_URL: _drop, ...rest } = PROD;
    void _drop;
    expect(checkFinalPrerequisites(rest)).toMatch(/CONTINUITY_DATABASE_URL is not set.*CONTINUITY_DB_PASSWORD.*Nothing was queued/);
  });
  it('refuses when the continuity URL is the worker login', () => {
    expect(checkFinalPrerequisites({ ...PROD, CONTINUITY_DATABASE_URL: PROD.WORKER_DATABASE_URL })).toMatch(/not the worker login/);
  });
  it('refuses when timestamping is disabled', () => {
    expect(checkFinalPrerequisites({ ...PROD, OTS_CALENDAR_URLS: 'disabled' })).toMatch(/timestamping/);
    expect(checkFinalPrerequisites({ ...PROD, OTS_CALENDAR_URLS: '' })).toMatch(/timestamping/);
    expect(checkFinalPrerequisites({ ...PROD, NODE_ENV: 'development' })).toMatch(/timestamping/);
  });
  it('never prints a connection string or password', () => {
    const msgs = [
      checkFinalPrerequisites({ ...PROD, CONTINUITY_DATABASE_URL: PROD.WORKER_DATABASE_URL }),
      checkFinalPrerequisites({ ...PROD, OTS_CALENDAR_URLS: 'disabled' }),
      checkFinalPrerequisites({ NODE_ENV: 'production' }),
    ].join('\n');
    expect(msgs).not.toMatch(/postgresql:|igaro_worker|igaro_continuity:/);
  });
});

describe('parseEnqueueArgs --wait', () => {
  const base = ['--institution', 'acme', '--reason', 'INSTITUTION_EXIT'];
  it('defaults to no wait and 300 s', () => {
    expect(parseEnqueueArgs(base)).toMatchObject({ wait: false, waitSeconds: 300 });
  });
  it('accepts --wait and a limit, and refuses a bad limit', () => {
    expect(parseEnqueueArgs([...base, '--wait', '--wait-seconds', '45'])).toMatchObject({ wait: true, waitSeconds: 45 });
    expect(() => parseEnqueueArgs([...base, '--wait', '--wait-seconds', '0'])).toThrow(/between/);
    expect(() => parseEnqueueArgs([...base, '--wait', '--wait-seconds', '99999'])).toThrow();
    expect(() => parseEnqueueArgs([...base, '--wait', '--wait-seconds', 'abc'])).toThrow(/whole number/);
    expect(() => parseEnqueueArgs([...base, '--wait-seconds', '45'])).toThrow(/only works with --wait/);
  });
});

function enq(slug: string, over: Partial<EnqueueResult> = {}): EnqueueResult {
  return { slug, institutionId: `inst-${slug}`, outcome: 'enqueued', snapshotId: `snap-${slug}`, jobId: `job-${slug}`, ...over };
}

function fakeDeps(jobs: Record<string, JobView | null | (() => JobView | null)>, shas: Record<string, string>): WaitDeps & { clock: { t: number } } {
  const clock = { t: 0 };
  return {
    clock,
    async getJob(id) {
      const j = jobs[id];
      return typeof j === 'function' ? j() : (j ?? null);
    },
    async getSnapshotSha(institutionId) {
      return shas[institutionId] ?? null;
    },
    async sleep(ms) {
      clock.t += ms;
    },
    now: () => clock.t,
  };
}

describe('waitForSnapshots', () => {
  it('reports created with the SHA-256, exit 0', async () => {
    const d = fakeDeps({ 'job-a': { state: 'completed' } }, { 'inst-a': SHA });
    const out = await waitForSnapshots(d, [enq('a')], true, 30);
    expect(out).toEqual([{ slug: 'a', status: 'created', sha256: SHA }]);
    expect(waitExitCode(out)).toBe(0);
    expect(formatWaitOutcome(out[0]!)).toBe(`a: created sha256=${SHA}`);
  });

  it('reports a refusal with the fixed code and a non-zero exit', async () => {
    const d = fakeDeps({ 'job-a': { state: 'completed', output: { refusal: 'NOT_FINAL_ROLE' } } }, {});
    const out = await waitForSnapshots(d, [enq('a')], true, 30);
    expect(out).toEqual([{ slug: 'a', status: 'refused', code: 'NOT_FINAL_ROLE' }]);
    expect(waitExitCode(out)).toBe(1);
    expect(formatWaitOutcome(out[0]!)).toBe('a: refused NOT_FINAL_ROLE');
  });

  it('never shows text from the job output that is not a fixed code', async () => {
    const d = fakeDeps({ 'job-a': { state: 'completed', output: { refusal: 'postgresql://x:secret@h/db' } } }, {});
    const out = await waitForSnapshots(d, [enq('a')], true, 30);
    expect(out[0]).toEqual({ slug: 'a', status: 'failed' });
    expect(JSON.stringify(out)).not.toContain('secret');
  });

  it('reports a failed job, a vanished job and a still-running job (time limit)', async () => {
    const d = fakeDeps(
      { 'job-f': { state: 'failed', output: { message: 'boom postgresql://u:p@h/d' } }, 'job-g': null, 'job-r': { state: 'active' } },
      {},
    );
    const out = await waitForSnapshots(d, [enq('f'), enq('g'), enq('r')], true, 10, 2000);
    expect(out.map((o) => o.status)).toEqual(['failed', 'failed', 'running']);
    expect(waitExitCode(out)).toBe(1);
    expect(JSON.stringify(out)).not.toContain('postgresql');
    // the limit is honoured: 10 s at 2 s a poll
    expect(d.clock.t).toBeLessThanOrEqual(12_000);
  });

  it('picks up a job that finishes while waiting', async () => {
    let polls = 0;
    const d = fakeDeps({ 'job-a': () => (++polls < 3 ? { state: 'active' } : { state: 'completed' }) }, {});
    const shas: Record<string, string> = {};
    d.getSnapshotSha = async (i) => (polls >= 3 ? (shas[i] = SHA) : null);
    const out = await waitForSnapshots(d, [enq('a')], true, 60);
    expect(out[0]).toMatchObject({ status: 'created' });
  });

  it('with --all, a mix keeps going: created, skipped (final exists) and refused are each reported; only skipped counts as fine', async () => {
    const d = fakeDeps({ 'job-a': { state: 'completed' }, 'job-c': { state: 'completed', output: { refusal: 'TIMESTAMPING_DISABLED' } } }, { 'inst-a': SHA });
    const out = await waitForSnapshots(
      d,
      [enq('a'), enq('b', { outcome: 'skipped_final_exists', jobId: undefined, snapshotId: undefined }), enq('c')],
      true,
      30,
    );
    expect(out.map((o) => o.status)).toEqual(['created', 'skipped', 'refused']);
    expect(waitExitCode(out)).toBe(1);
    expect(waitExitCode(out.slice(0, 2))).toBe(0);
  });

  it('an already queued job, a missing institution and a named institution with a final list are not success', async () => {
    const d = fakeDeps({}, {});
    const out = await waitForSnapshots(
      d,
      [
        enq('q', { outcome: 'already_queued', jobId: undefined }),
        enq('n', { outcome: 'not_found' }),
        enq('x', { outcome: 'refused_final_exists' }),
      ],
      true,
      5,
    );
    expect(out.map((o) => o.status)).toEqual(['running', 'refused', 'refused']);
    expect(waitExitCode(out)).toBe(1);
  });
});

// The real command (compiled), run as the operator script runs it. Skipped when the worker has not been built.
describe('continuity-snapshot command: refusal before queueing (T-135)', () => {
  const cli = fileURLToPath(new URL('../dist/continuity-snapshot-cli.js', import.meta.url));
  const run = (env: Record<string, string>, extra: string[] = []) =>
    spawnSync(process.execPath, [cli, '--institution', 'acme', '--reason', 'INSTITUTION_EXIT', ...extra], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '', ...env },
      timeout: 20_000,
    });

  it.skipIf(!existsSync(cli))('exits 1 with a plain message and never connects when the continuity login is missing', () => {
    // The worker URL points at a closed port: a connection attempt would make the message differ.
    const r = run({ NODE_ENV: 'production', WORKER_DATABASE_URL: 'postgresql://igaro_worker:s3cretpw@127.0.0.1:1/igaro' }, ['--wait']);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/CONTINUITY_DATABASE_URL is not set/);
    expect(r.stderr + r.stdout).not.toContain('s3cretpw');
    expect(r.stdout).toBe('');
  });

  it.skipIf(!existsSync(cli))('exits 1 when timestamping is disabled', () => {
    const r = run({
      NODE_ENV: 'production',
      OTS_CALENDAR_URLS: 'disabled',
      WORKER_DATABASE_URL: 'postgresql://igaro_worker:s3cretpw@127.0.0.1:1/igaro',
      CONTINUITY_DATABASE_URL: 'postgresql://igaro_continuity:s3cretpw2@127.0.0.1:1/igaro',
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/timestamping/);
    expect(r.stderr).not.toContain('s3cretpw');
  });
});
