import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// T-096: the credential history shows local relative times (T-095 helper), not raw UTC timestamps.
describe('credential detail history', () => {
  const src = readFileSync(join(__dirname, '../app/dashboard/credentials/[id]/detail.tsx'), 'utf8');
  it('uses RelativeTime for event times and no raw UTC formatter', () => {
    expect(src).toContain("from '@/components/relative-time'");
    expect(src).toContain('<RelativeTime iso={ev.createdAt} />');
    expect(src).not.toContain('formatDateTime');
  });
  it('history list does not force no-wrap (375 px safe)', () => {
    expect(src).not.toMatch(/whitespace-nowrap/);
  });
});
