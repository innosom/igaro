import { describe, expect, it } from 'vitest';
import {
  alertResultLabel,
  areaAllowed,
  canResend,
  canSuspend,
  historyEvents,
  inviteLabel,
  slugMatches,
  statTiles,
  validateInstitutionDraft,
  validateInstitutionName,
  validateSlug,
} from './platform';
import { detail, stats } from './platform-fixtures';

describe('statTiles', () => {
  it('builds four tiles with the right figures', () => {
    const t = statTiles(stats);
    expect(t.map((x) => x.value)).toEqual([5, 100, 42, 0]);
    expect(t[0]!.detail).toBe('4 active, 1 suspended');
    expect(t[1]!.detail).toBe('80 active, 8 revoked');
    expect(t[2]!.detail).toBe('150 in 30 days');
  });
  it('outlines the forgery tile only above zero', () => {
    expect(statTiles(stats)[3]!.alert).toBe(false);
    expect(statTiles({ ...stats, failedVerifications: { last30Days: 1 } }).map((x) => x.alert)).toEqual([false, false, false, true]);
  });
});

describe('invite helpers', () => {
  it('labels each state', () => {
    expect(inviteLabel('ACCEPTED')).toEqual({ text: 'Accepted', tone: 'normal' });
    expect(inviteLabel('PENDING')).toEqual({ text: 'Pending', tone: 'muted' });
    expect(inviteLabel('EXPIRED')).toEqual({ text: 'Invite expired', tone: 'expired' });
    expect(inviteLabel(null).text).toBe('No admin');
  });
  it('allows resend only for pending or expired', () => {
    expect([canResend('ACCEPTED'), canResend('PENDING'), canResend('EXPIRED')]).toEqual([false, true, true]);
  });
});

describe('suspend confirmation', () => {
  it('matches the slug exactly', () => {
    expect(slugMatches('uni-x', 'uni-x')).toBe(true);
    expect(slugMatches('uni-x', ' uni-x ')).toBe(true);
    for (const t of ['', 'uni', 'UNI-X', 'uni-xx']) expect(slugMatches('uni-x', t), t).toBe(false);
  });
  it('needs both a reason and the slug', () => {
    expect(canSuspend('uni-x', 'uni-x', 'Unpaid')).toBe(true);
    expect(canSuspend('uni-x', 'uni-y', 'Unpaid')).toBe(false);
    expect(canSuspend('uni-x', 'uni-x', '   ')).toBe(false);
    expect(canSuspend('uni-x', 'uni-x', 'x'.repeat(501))).toBe(false);
  });
});

describe('alertResultLabel', () => {
  it('reads plainly', () => {
    expect(alertResultLabel('VERIFICATION_FAILED')).toBe('Verification failed');
    expect(alertResultLabel('KEY_COMPROMISED')).toBe('Key compromised');
  });
});

describe('historyEvents', () => {
  it('lists events newest first with the reason on suspended', () => {
    const e = historyEvents({ ...detail, reactivatedAt: '2026-11-12T00:00:00Z' });
    expect(e.map((x) => x.key)).toEqual(['reactivated', 'suspended', 'invited', 'created']);
    expect(e[1]!.note).toBe('Unpaid');
    expect(e[2]!.at).toBe('2026-11-02T00:00:00Z');
  });
  it('omits events that never happened', () => {
    expect(historyEvents({ ...detail, suspendedAt: null, reactivatedAt: null, admins: [] }).map((x) => x.key)).toEqual(['created']);
  });
});

describe('rename history and validation (T-113)', () => {
  it('lists renames in history, newest first, with old and new name', () => {
    const e = historyEvents({
      ...detail,
      renames: [
        { from: 'B', to: 'C', at: '2026-12-02T00:00:00Z' },
        { from: 'A', to: 'B', at: '2026-12-01T00:00:00Z' },
      ],
    });
    expect(e.slice(0, 2).map((x) => x.key)).toEqual(['renamed-0', 'renamed-1']);
    expect(e[0]!.label).toContain('“B” to “C”');
  });
  it('validates length, trimming, control characters and unchanged names', () => {
    expect(validateInstitutionName('', 'Old')).toBeDefined();
    expect(validateInstitutionName('   ', 'Old')).toBeDefined();
    expect(validateInstitutionName('x'.repeat(121), 'Old')).toBeDefined();
    expect(validateInstitutionName('x'.repeat(120), 'Old')).toBeUndefined();
    expect(validateInstitutionName('  Tolmô  ', 'Old')).toBeUndefined();
    expect(validateInstitutionName('To\nlmo', 'Old')).toBeDefined();
    expect(validateInstitutionName(' Old ', 'Old')).toBeDefined();
  });
});

describe('validateSlug', () => {
  it('accepts valid slugs', () => {
    for (const s of ['abc', 'a-b', 'uni-2027', 'a'.repeat(40)]) expect(validateSlug(s)).toBeUndefined();
  });
  it('rejects invalid slugs', () => {
    for (const s of ['', 'ab', 'a'.repeat(41), 'Abc', 'a_b', 'a b', '-abc', 'abc-', 'abé']) {
      expect(validateSlug(s), s).toBeTruthy();
    }
  });
});

describe('validateInstitutionDraft', () => {
  it('reports every bad field', () => {
    expect(Object.keys(validateInstitutionDraft({ name: ' ', slug: '-x', adminEmail: 'nope' })).sort()).toEqual([
      'adminEmail',
      'name',
      'slug',
    ]);
  });
  it('passes a good draft', () => {
    expect(validateInstitutionDraft({ name: 'Uni', slug: 'uni', adminEmail: 'a@b.co' })).toEqual({});
  });
});

describe('areaAllowed', () => {
  it('separates the two roles', () => {
    expect(areaAllowed('PLATFORM_ADMIN', '/dashboard/platform')).toBe(true);
    expect(areaAllowed('PLATFORM_ADMIN', '/dashboard')).toBe(false);
    expect(areaAllowed('PLATFORM_ADMIN', '/dashboard/import')).toBe(false);
    expect(areaAllowed('INSTITUTION_ADMIN', '/dashboard/import')).toBe(true);
    expect(areaAllowed('INSTITUTION_ADMIN', '/dashboard/platform')).toBe(false);
    expect(areaAllowed('INSTITUTION_ADMIN', '/dashboard/platformx')).toBe(true);
  });
});
