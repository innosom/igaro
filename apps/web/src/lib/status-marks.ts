// T-091: the brand kit's status marks (docs/brand/v1.0/06-badges) for the verification and holder pages. Pure data, so the
// tests can check every outcome. Five badges come from the kit; the other three (VERIFICATION FAILED, NOT FOUND,
// VALID WITH WARNING) are generated in the same style by scripts/gen-status-badges.mjs. All files are served from
// /brand/status on our own origin. The status colours are fixed (ADR 0052 R5): an institution theme never reaches them.

export type MarkKey =
  | 'verified'
  | 'valid-with-warning'
  | 'suspended'
  | 'revoked'
  | 'superseded'
  | 'expired'
  | 'not-found'
  | 'verification-failed';

export interface StatusMark {
  /** File under /brand/status, without the extension. */
  file: `status-${MarkKey}`;
  /** The word written in the badge. It is the image's alt text; the page also states it as real text. */
  word: string;
  /** Intrinsic size of the artwork (viewBox), so the browser reserves the box. */
  width: number;
  height: 56;
  /** The large icon shown with it (a kit icon where one exists, otherwise a lucide icon of the same outline style). */
  icon: 'verified' | 'suspended' | 'revoked' | 'expired' | 'superseded' | 'warning' | 'question' | 'alert';
  /** The kit status colour (badge fill, banner border and icon colour). */
  colour: string;
}

export const STATUS_MARKS: Record<MarkKey, StatusMark> = {
  verified: { file: 'status-verified', word: 'VERIFIED', width: 183.42, height: 56, icon: 'verified', colour: '#1E7A46' },
  'valid-with-warning': {
    file: 'status-valid-with-warning',
    word: 'VALID WITH WARNING',
    width: 332.29,
    height: 56,
    icon: 'warning',
    colour: '#9A5B00',
  },
  suspended: { file: 'status-suspended', word: 'SUSPENDED', width: 215.39, height: 56, icon: 'suspended', colour: '#9A5B00' },
  revoked: { file: 'status-revoked', word: 'REVOKED', width: 188.47, height: 56, icon: 'revoked', colour: '#B42318' },
  superseded: { file: 'status-superseded', word: 'SUPERSEDED', width: 226.89, height: 56, icon: 'superseded', colour: '#3446B8' },
  expired: { file: 'status-expired', word: 'EXPIRED', width: 177.04, height: 56, icon: 'expired', colour: '#5F5E5A' },
  'not-found': { file: 'status-not-found', word: 'NOT FOUND', width: 211.96, height: 56, icon: 'question', colour: '#5F5E5A' },
  'verification-failed': {
    file: 'status-verification-failed',
    word: 'VERIFICATION FAILED',
    width: 323.66,
    height: 56,
    icon: 'alert',
    colour: '#B42318',
  },
};

export const markSrc = (m: StatusMark): string => `/brand/status/${m.file}.svg`;

/** Verification result code (RESULTS in verify.ts) to its mark. */
export function markForResult(result: string): StatusMark {
  switch (result) {
    case 'VERIFIED':
      return STATUS_MARKS.verified;
    case 'VALID_WITH_WARNING':
      return STATUS_MARKS['valid-with-warning'];
    case 'SUSPENDED':
      return STATUS_MARKS.suspended;
    case 'REVOKED':
      return STATUS_MARKS.revoked;
    case 'SUPERSEDED':
      return STATUS_MARKS.superseded;
    case 'EXPIRED':
      return STATUS_MARKS.expired;
    case 'NOT_FOUND':
      return STATUS_MARKS['not-found'];
    default:
      return STATUS_MARKS['verification-failed'];
  }
}

/** Credential status (holder page) to its mark; null for a status the kit has no mark for (for example DRAFT). */
export function markForCredentialStatus(status: string): StatusMark | null {
  switch (status) {
    case 'ACTIVE':
      return null; // never claim VERIFIED here: /h/ performs no signature check (verify at /v/)
    case 'SUSPENDED':
      return STATUS_MARKS.suspended;
    case 'REVOKED':
      return STATUS_MARKS.revoked;
    case 'SUPERSEDED':
      return STATUS_MARKS.superseded;
    case 'EXPIRED':
      return STATUS_MARKS.expired;
    default:
      return null;
  }
}
