// T-088: every preview row carries the name and external ID written in the file (pure validation, no database).
import { describe, expect, it } from 'vitest';
import { validateRows, type TypeInfo } from './credential-import.js';

const type = { code: 'CERT', schema: {}, defs: [] } as unknown as TypeInfo;

describe('preview rows name the person', () => {
  it('returns fullName and externalId for ready, bad-email and missing-photo rows', () => {
    const records = [
      ['fullName', 'externalId', 'email', 'credentialType'],
      ['Ada Lovelace', 'A-1', 'ada@example.org', 'CERT'],
      ['Bob Bad', 'B-2', 'not-an-email', 'CERT'],
      ['Cy NoPhoto', 'C-3', '', 'CERT'],
    ];
    const v = validateRows(records, [type], new Map(), new Set(['a-1', 'b-2']), new Map([['a-1', true], ['b-2', true]]));
    expect(v.results.map((r) => [r.fullName, r.externalId])).toEqual([
      ['Ada Lovelace', 'A-1'],
      ['Bob Bad', 'B-2'],
      ['Cy NoPhoto', 'C-3'],
    ]);
  });
});
