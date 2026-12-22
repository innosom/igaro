// Unit tests for the re-sign command arguments and its early refusals (T-132, ADR 0085 decision 3). No database, no storage.
import { describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { MemoryWorkerStorage } from './card-storage.js';
import { parseResignArgs, resignFinalSnapshots, ResignUsageError } from './continuity-resign.js';
import { createLogger } from './logger.js';

describe('continuity-snapshot --resign arguments', () => {
  it('accepts --institution or --all, always with --previous-signer', () => {
    expect(parseResignArgs(['--resign', '--institution', 'cont-test', '--previous-signer', 'head-1'])).toEqual({
      institution: 'cont-test',
      all: false,
      previousSigner: 'head-1',
    });
    expect(parseResignArgs(['--resign', '--all', '--previous-signer', 'head_1'])).toEqual({ all: true, previousSigner: 'head_1' });
  });

  it('refuses a missing or bad value, both targets, none, and anything unknown', () => {
    const bad: string[][] = [
      ['--institution', 'cont-test', '--previous-signer', 'k'], // no --resign
      ['--resign', '--institution', 'cont-test'], // no previous signer
      ['--resign', '--all'],
      ['--resign', '--previous-signer', 'k'], // no target
      ['--resign', '--all', '--institution', 'cont-test', '--previous-signer', 'k'],
      ['--resign', '--institution', 'Bad Slug', '--previous-signer', 'k'],
      ['--resign', '--all', '--previous-signer', 'has space'],
      ['--resign', '--all', '--previous-signer', 'x'.repeat(65)],
      ['--resign', '--all', '--previous-signer', '--all'],
      ['--resign', '--all', '--previous-signer', 'k', '--reason', 'DRILL'],
    ];
    for (const argv of bad) expect(() => parseResignArgs(argv), argv.join(' ')).toThrow(ResignUsageError);
  });
});

describe('resign refuses the same key before touching anything', () => {
  it('current AUDIT_HEAD_KEY_ID equals --previous-signer: refused, the pool is never used', async () => {
    const pool = { connect: () => { throw new Error('must not connect'); } } as unknown as Pool;
    const out = await resignFinalSnapshots(
      { pool, signer: { kid: 'head-1', load: () => { throw new Error('must not load'); } }, storage: new MemoryWorkerStorage(), logger: createLogger('silent') },
      { all: true, previousSigner: 'head-1' },
    );
    expect(out).toMatchObject([{ outcome: 'refused', refusal: 'SAME_KEY' }]);
  });
});
