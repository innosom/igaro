import { describe, expect, it, vi } from 'vitest';
import {
  BULK_JOB_PRIORITY,
  CARD_RENDER_BATCH_SIZE,
  EMAIL_DELIVER_BATCH_SIZE,
  createRateLimiter,
  drainWorkOptions,
  settleEach,
} from './drain.js';
import { ConfigError, parseMailRate } from './config.js';
import { enqueueCardRender } from './card-render-job.js';
import { enqueueHolderDelivery } from './holder-delivery-job.js';
import { randomBytes } from 'node:crypto';

const ID1 = '11111111-1111-4111-8111-111111111111';
const ID2 = '22222222-2222-4222-8222-222222222222';

describe('drainWorkOptions', () => {
  it('drains back to back: burst while batches are full, each job settled on its own', () => {
    const o = drainWorkOptions(EMAIL_DELIVER_BATCH_SIZE, 2);
    expect(o).toMatchObject({ perJobResults: true, burstWhenBatchFull: true, includeMetadata: true, pollingIntervalSeconds: 2 });
    // burstWhenBatchFull is ignored by pg-boss at batchSize 1, so a drain batch must be larger than 1.
    expect(EMAIL_DELIVER_BATCH_SIZE).toBeGreaterThan(1);
    expect(CARD_RENDER_BATCH_SIZE).toBeGreaterThan(1);
    expect(drainWorkOptions(3).pollingIntervalSeconds).toBe(2);
  });
});

describe('settleEach', () => {
  it('runs jobs in order and a failure settles only its own job (no re-send of the others)', async () => {
    const seen: string[] = [];
    const jobs = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
    const out = await settleEach(jobs, async (j) => {
      seen.push(j.id);
      if (j.id === 'b') throw Object.assign(new Error('smtp said no to someone@example.com'), { name: 'SmtpError' });
    });
    expect(seen).toEqual(['a', 'b', 'c']);
    expect(out).toEqual([
      { id: 'a', status: 'completed' },
      { id: 'b', status: 'failed', output: { reason: 'SmtpError' } },
      { id: 'c', status: 'completed' },
    ]);
    // The error message (which may hold an address) never reaches the stored job output.
    expect(JSON.stringify(out)).not.toContain('example.com');
  });

  it('restores priority then age order inside a batch (pg-boss returns a batch in no promised order)', async () => {
    const t = (n: number) => new Date(2026, 0, 1, 0, 0, n);
    const seen: string[] = [];
    await settleEach(
      [
        { id: 'bulk-new', priority: -10, createdOn: t(3) },
        { id: 'bulk-old', priority: -10, createdOn: t(1) },
        { id: 'single', priority: 0, createdOn: t(5) },
        { id: 'tie-a', priority: -10, createdOn: t(3) },
      ],
      async (j) => {
        seen.push(j.id);
      },
    );
    expect(seen).toEqual(['single', 'bulk-old', 'bulk-new', 'tie-a']);
  });

  it('waits for each job before starting the next', async () => {
    let running = 0;
    let maxRunning = 0;
    await settleEach([{ id: '1' }, { id: '2' }, { id: '3' }], async () => {
      running++;
      maxRunning = Math.max(maxRunning, running);
      await new Promise((r) => setTimeout(r, 5));
      running--;
    });
    expect(maxRunning).toBe(1);
  });
});

describe('createRateLimiter', () => {
  function fakeClock() {
    let t = 1_000_000;
    const sleeps: number[] = [];
    return {
      sleeps,
      now: () => t,
      sleep: async (ms: number) => {
        sleeps.push(ms);
        t += ms;
      },
    };
  }

  it('spaces sends 1/rate apart and does not delay the first send', async () => {
    const c = fakeClock();
    const l = createRateLimiter(2, c);
    await l.wait();
    await l.wait();
    await l.wait();
    expect(c.sleeps).toEqual([500, 500]);
  });

  it('does not accumulate credit while idle (no burst after a pause)', async () => {
    const c = fakeClock();
    const l = createRateLimiter(4, c);
    await l.wait();
    await c.sleep(10_000);
    c.sleeps.length = 0;
    await l.wait();
    await l.wait();
    expect(c.sleeps).toEqual([250]);
  });

  it('queues concurrent callers one slot apart, in call order', async () => {
    const c = fakeClock();
    const l = createRateLimiter(1, c);
    const order: number[] = [];
    await Promise.all([1, 2, 3].map((n) => l.wait().then(() => order.push(n))));
    expect(order).toEqual([1, 2, 3]);
    // The fake sleep advances the shared clock, so each later caller sees the earlier sleeps already elapsed.
    expect(c.sleeps).toEqual([1000, 1000]);
  });

  it('rejects rates outside the safe range', () => {
    expect(() => createRateLimiter(0)).toThrow(RangeError);
    expect(() => createRateLimiter(1000)).toThrow(RangeError);
    expect(() => createRateLimiter(Number.NaN)).toThrow(RangeError);
  });
});

describe('MAIL_SEND_RATE_PER_SECOND', () => {
  it('defaults to a safe 2 per second', () => {
    expect(parseMailRate(undefined)).toBe(2);
    expect(parseMailRate('')).toBe(2);
  });
  it('accepts a decimal in range', () => {
    expect(parseMailRate('0.5')).toBe(0.5);
    expect(parseMailRate(' 10 ')).toBe(10);
  });
  it.each(['0', '0.01', '51', '-1', 'fast', '1e2', 'Infinity'])('refuses %s, naming the variable', (v) => {
    expect(() => parseMailRate(v)).toThrow(ConfigError);
    expect(() => parseMailRate(v)).toThrow(/MAIL_SEND_RATE_PER_SECOND/);
  });
});

describe('bulk jobs queue behind interactive ones', () => {
  it('card.render: bulk gets the low priority, interactive sets none (default 0)', async () => {
    const send = vi.fn().mockResolvedValue('job-id');
    await enqueueCardRender({ send }, { institutionId: ID1, credentialId: ID2 });
    await enqueueCardRender({ send }, { institutionId: ID1, credentialId: ID2, bulk: true });
    expect(send.mock.calls[0]![2]).not.toHaveProperty('priority');
    expect(send.mock.calls[1]![2]).toMatchObject({ priority: BULK_JOB_PRIORITY });
    // The flag is queue metadata only; the job data stays ids only.
    expect(send.mock.calls[1]![1]).toEqual({ institutionId: ID1, credentialId: ID2 });
    // Singleton key is kept, so a duplicate stays a no-op.
    expect(send.mock.calls[1]![2]).toMatchObject({ singletonKey: `card.render:${ID2}` });
  });

  it('email.deliver: bulk gets the low priority and the sealed data does not carry the flag', async () => {
    const send = vi.fn().mockResolvedValue('job-id');
    const key = randomBytes(32);
    const base = { institutionId: ID1, credentialId: ID2, to: 'a@example.test', holderToken: 'A'.repeat(22) };
    await enqueueHolderDelivery({ send }, base, key);
    await enqueueHolderDelivery({ send }, { ...base, bulk: true }, key);
    expect(send.mock.calls[0]![2]).not.toHaveProperty('priority');
    expect(send.mock.calls[1]![2]).toMatchObject({ priority: BULK_JOB_PRIORITY, singletonKey: `email.deliver:${ID2}` });
    expect(Object.keys(send.mock.calls[1]![1] as object).sort()).toEqual(['credentialId', 'institutionId', 'sealed']);
  });

  it('bulk priority is below the default of 0', () => {
    expect(BULK_JOB_PRIORITY).toBeLessThan(0);
  });
});
