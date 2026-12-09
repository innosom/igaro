// Test fixtures for the platform admin screens (used by *.test.* files only).
import type { InstitutionDetail, PlatformAlert, PlatformInstitution, PlatformStats } from './platform';

export const stats: PlatformStats = {
  institutions: { total: 5, active: 4, suspended: 1 },
  credentials: { total: 100, draft: 2, active: 80, expired: 3, suspended: 5, revoked: 8, superseded: 2 },
  verifications: { last7Days: 42, last30Days: 150 },
  failedVerifications: { last30Days: 0 },
};

const base = { createdAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-01T00:00:00Z', activeKid: 'kid-abc' };

export const institutions: PlatformInstitution[] = [
  { ...base, id: 'i1', name: 'Alpha University', slug: 'alpha-uni', status: 'ACTIVE', credentialCount: 12, firstAdminInvite: 'ACCEPTED', lastSuspensionReason: null },
  { ...base, id: 'i2', name: 'Beta College', slug: 'beta-college', status: 'ACTIVE', credentialCount: 0, firstAdminInvite: 'PENDING', lastSuspensionReason: null },
  { ...base, id: 'i3', name: 'Gamma Institute', slug: 'gamma', status: 'SUSPENDED', credentialCount: 3, firstAdminInvite: 'EXPIRED', lastSuspensionReason: 'Unpaid' },
  { ...base, id: 'i4', name: 'Delta School', slug: 'delta', status: 'ACTIVE', credentialCount: 1, firstAdminInvite: null, lastSuspensionReason: null },
];

export const alerts: PlatformAlert[] = [
  { time: '2026-12-08T10:00:00Z', institutionName: 'Alpha University', institutionSlug: 'alpha-uni', credentialNumber: 'STU-0001', result: 'VERIFICATION_FAILED' },
  { time: '2026-12-07T10:00:00Z', institutionName: 'Beta College', institutionSlug: 'beta-college', credentialNumber: null, result: 'KEY_COMPROMISED' },
];

export const detail: InstitutionDetail = {
  ...base,
  id: 'i3',
  name: 'Gamma Institute',
  slug: 'gamma',
  status: 'SUSPENDED',
  lastSuspensionReason: 'Unpaid',
  suspendedAt: '2026-11-10T00:00:00Z',
  reactivatedAt: null,
  admins: [
    { id: 'a1', email: 'admin@gamma.example', inviteState: 'EXPIRED', invitedAt: '2026-11-02T00:00:00Z', inviteExpiresAt: '2026-11-09T00:00:00Z', acceptedAt: null },
    { id: 'a2', email: 'two@gamma.example', inviteState: 'PENDING', invitedAt: '2026-11-03T00:00:00Z', inviteExpiresAt: '2026-12-30T00:00:00Z', acceptedAt: null },
    { id: 'a3', email: 'three@gamma.example', inviteState: 'ACCEPTED', invitedAt: '2026-11-03T00:00:00Z', inviteExpiresAt: null, acceptedAt: '2026-11-04T00:00:00Z' },
  ],
  keys: [
    { kid: 'kid-abc', status: 'ACTIVE', createdAt: '2026-11-01T00:00:00Z' },
    { kid: 'kid-old', status: 'RETIRED', createdAt: '2026-10-01T00:00:00Z' },
  ],
  counts: { credentials: 3, holders: 2, credentialTypes: 1, admins: 3 },
};
