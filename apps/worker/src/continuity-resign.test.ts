// Unit tests for the re-sign command arguments and its early refusals (T-132, ADR 0085 decision 3). No database, no storage.
import { describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { MemoryWorkerStorage } from './card-storage.js';
import { parseResignArgs, resignFinalSnapshots, ResignUsageError } from './continuity-resign.js';
import { createLogger } from './logger.js';
import { ConfigError, parseCompromisedHeadKids } from './config.js';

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

describe('AUDIT_HEAD_KEYS_META on the worker (T-134)', () => {
  it('collects COMPROMISED kids, ignores others, empty is fine, bad JSON/status/members/dates are errors', () => {
    const meta = JSON.stringify({ a: { status: 'COMPROMISED', createdAt: '2026-01-01T00:00:00Z', retiredAt: '2026-02-01T00:00:00Z' }, b: { status: 'RETIRED' }, c: { status: 'ACTIVE' } });
    expect([...parseCompromisedHeadKids(meta)]).toEqual(['a']);
    expect(parseCompromisedHeadKids(undefined).size).toBe(0);
    expect(parseCompromisedHeadKids('  ').size).toBe(0);
    for (const bad of ['{', '[]', '{"a":{"status":"WEIRD"}}', '{"a":{"status":"ACTIVE","x":1}}', '{"a":{"status":"ACTIVE","createdAt":"yesterday"}}', '{"bad kid":{"status":"ACTIVE"}}']) {
      expect(() => parseCompromisedHeadKids(bad), bad).toThrow(ConfigError);
    }
  });
});

describe('resign refuses a COMPROMISED current key before touching anything', () => {
  it('refused SIGNER_COMPROMISED, the pool is never used and the key is never loaded', async () => {
    const pool = { connect: () => { throw new Error('must not connect'); } } as unknown as Pool;
    const out = await resignFinalSnapshots(
      { pool, signer: { kid: 'head-2', load: () => { throw new Error('must not load'); } }, storage: new MemoryWorkerStorage(), logger: createLogger('silent'), compromisedKids: new Set(['head-2']) },
      { all: true, previousSigner: 'head-1' },
    );
    expect(out).toMatchObject([{ outcome: 'refused', refusal: 'SIGNER_COMPROMISED' }]);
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
