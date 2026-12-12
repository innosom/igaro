// Pure helpers for the platform admin screens.

export interface PlatformInstitution {
  id: string;
  name: string;
  slug: string;
  status: string;
  createdAt: string;
  updatedAt: string;
  activeKid: string | null;
  /** Credentials that are not DRAFT (list only). */
  credentialCount?: number;
  firstAdminInvite?: InviteState | null;
  lastSuspensionReason?: string | null;
}

export type InviteState = 'ACCEPTED' | 'PENDING' | 'EXPIRED';

export interface PlatformStats {
  institutions: { total: number; active: number; suspended: number };
  credentials: { total: number; draft: number; active: number; expired: number; suspended: number; revoked: number; superseded: number };
  verifications: { last7Days: number; last30Days: number };
  failedVerifications: { last30Days: number };
}

export interface PlatformAlert {
  time: string;
  institutionName: string;
  institutionSlug: string;
  credentialNumber: string | null;
  result: string;
}

export interface InstitutionAdmin {
  id: string;
  email: string;
  inviteState: InviteState;
  invitedAt: string | null;
  inviteExpiresAt: string | null;
  acceptedAt: string | null;
}

export interface InstitutionDetail extends PlatformInstitution {
  lastSuspensionReason: string | null;
  suspendedAt: string | null;
  reactivatedAt: string | null;
  /** Renames, newest first (T-113). */
  renames?: { from: string; to: string; at: string }[];
  admins: InstitutionAdmin[];
  keys: { kid: string; status: string; createdAt: string }[];
  counts: { credentials: number; holders: number; credentialTypes: number; admins: number };
}

export interface StatTile {
  key: 'institutions' | 'credentials' | 'scans' | 'forgery';
  label: string;
  value: number;
  detail: string;
  /** Red outline: only the forgery tile, only when above zero. */
  alert: boolean;
}

export function statTiles(s: PlatformStats): StatTile[] {
  const failed = s.failedVerifications.last30Days;
  return [
    { key: 'institutions', label: 'Institutions', value: s.institutions.total, detail: `${s.institutions.active} active, ${s.institutions.suspended} suspended`, alert: false },
    { key: 'credentials', label: 'Credentials', value: s.credentials.total, detail: `${s.credentials.active} active, ${s.credentials.revoked} revoked`, alert: false },
    { key: 'scans', label: 'Scans in 7 days', value: s.verifications.last7Days, detail: `${s.verifications.last30Days} in 30 days`, alert: false },
    { key: 'forgery', label: 'Forgery alerts in 30 days', value: failed, detail: failed > 0 ? 'Altered or forged credentials detected' : 'None detected', alert: failed > 0 },
  ];
}

/** Admin invite text. Never a status colour: Accepted is normal text, Pending muted Stone, Expired plain text with a small icon. */
export function inviteLabel(state: InviteState | null | undefined): { text: string; tone: 'normal' | 'muted' | 'expired' } {
  switch (state) {
    case 'ACCEPTED':
      return { text: 'Accepted', tone: 'normal' };
    case 'PENDING':
      return { text: 'Pending', tone: 'muted' };
    case 'EXPIRED':
      return { text: 'Invite expired', tone: 'expired' };
    default:
      return { text: 'No admin', tone: 'muted' };
  }
}

export const canResend = (state: InviteState): boolean => state === 'PENDING' || state === 'EXPIRED';

export function alertResultLabel(result: string): string {
  if (result === 'VERIFICATION_FAILED') return 'Verification failed';
  if (result === 'KEY_COMPROMISED') return 'Key compromised';
  return result;
}

/** Typing the slug confirms a suspension: exact match after trimming. */
export const slugMatches = (slug: string, typed: string): boolean => typed.trim() === slug;

/** The suspend button is enabled only with a valid reason and the exact slug. */
export function canSuspend(slug: string, typed: string, reason: string): boolean {
  const r = reason.trim();
  return slugMatches(slug, typed) && r.length > 0 && r.length <= 500;
}

export interface HistoryEvent {
  key: 'created' | 'invited' | 'suspended' | 'reactivated' | `renamed-${number}`;
  label: string;
  at: string;
  note?: string;
}

/** History card rows, newest first. Suspended carries the reason; "invited" is the earliest invite. */
export function historyEvents(d: InstitutionDetail): HistoryEvent[] {
  const ev: HistoryEvent[] = [{ key: 'created', label: 'Institution created', at: d.createdAt }];
  const invites = d.admins.map((a) => a.invitedAt).filter((x): x is string => !!x).sort();
  if (invites[0]) ev.push({ key: 'invited', label: 'Admin invited', at: invites[0] });
  if (d.suspendedAt) ev.push({ key: 'suspended', label: 'Suspended', at: d.suspendedAt, ...(d.lastSuspensionReason ? { note: d.lastSuspensionReason } : {}) });
  if (d.reactivatedAt) ev.push({ key: 'reactivated', label: 'Reactivated', at: d.reactivatedAt });
  (d.renames ?? []).forEach((r, i) =>
    ev.push({ key: `renamed-${i}`, label: `Renamed from “${r.from}” to “${r.to}”`, at: r.at }),
  );
  return ev.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}

/** Rename: 1-120 chars after trimming, no control characters, and not the current name (same rule as the API). */
export function validateInstitutionName(input: string, current: string): string | undefined {
  const n = input.trim();
  if (!n) return 'A name is required.';
  if (n.length > 120) return 'The name can be at most 120 characters.';
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f-\u009f]/.test(n)) return 'The name cannot contain control characters.';
  if (n === current) return 'This is already the name.';
  return undefined;
}

/** Slug: 3-40 chars of [a-z0-9-], no leading or trailing hyphen (same rule as the API). */
export function validateSlug(slug: string): string | undefined {
  if (!slug) return 'A slug is required.';
  if (slug.length < 3 || slug.length > 40) return 'The slug must be 3 to 40 characters.';
  if (!/^[a-z0-9-]+$/.test(slug)) return 'Use only lower-case letters, digits and hyphens.';
  if (slug.startsWith('-') || slug.endsWith('-')) return 'The slug cannot start or end with a hyphen.';
  return undefined;
}

export function validateEmail(email: string): string | undefined {
  const e = email.trim();
  if (!e) return 'An admin email is required.';
  if (e.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) return 'Enter a valid email address.';
  return undefined;
}

export function validateInstitutionDraft(d: { name: string; slug: string; adminEmail: string }): Record<string, string> {
  const errors: Record<string, string> = {};
  if (!d.name.trim()) errors.name = 'A name is required.';
  else if (d.name.trim().length > 200) errors.name = 'The name must be 200 characters or fewer.';
  const s = validateSlug(d.slug);
  if (s) errors.slug = s;
  const m = validateEmail(d.adminEmail);
  if (m) errors.adminEmail = m;
  return errors;
}

/** Which areas a role may see. Shell uses this to avoid rendering the other role's screens. */
export function areaAllowed(role: 'PLATFORM_ADMIN' | 'INSTITUTION_ADMIN', path: string): boolean {
  const platform = path === '/dashboard/platform' || path.startsWith('/dashboard/platform/');
  return role === 'PLATFORM_ADMIN' ? platform : !platform;
}
