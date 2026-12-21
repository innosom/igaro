// Content of the public /continuity page (T-124). Plain English, taken from docs/continuity.md. It is a promise about what
// happens if iGARO stops or an institution leaves: nothing here says that has happened.
import { REPO_URL } from './developers';

export const CONTINUITY_KEY_YEARS_DEFAULT = 10;
export const CONTINUITY_KEY_YEARS_MIN = 5;

/**
 * Same rule as continuityKeyYears() in packages/db/src/continuity-config.ts (whole number, at least 5, default 10), except
 * that a public page must never throw: anything unset, invalid or below the minimum falls back to the default.
 */
export function continuityYears(raw: string | undefined | null): number {
  const v = typeof raw === 'string' ? raw.trim() : '';
  if (!/^[0-9]{1,3}$/.test(v)) return CONTINUITY_KEY_YEARS_DEFAULT;
  const n = Number(v);
  return n >= CONTINUITY_KEY_YEARS_MIN ? n : CONTINUITY_KEY_YEARS_DEFAULT;
}

export const CONTINUITY_DOC_HREF = `${REPO_URL}/blob/main/docs/continuity.md`;
export const CONTINUITY_FOLDER_HREF = `${REPO_URL}/tree/main/continuity`;

export const CONTINUITY_INTRO =
  'Every iGARO credential is signed by the institution that issued it, and anyone can check that signature without iGARO, using the free, open-source verify tool. What normally needs iGARO is the status: whether the institution has since revoked, suspended or replaced the credential. So we make three promises. They apply if iGARO stops operating, or if an institution stops using it.';

export interface Promise3 {
  id: string;
  title: string;
  text: (years: number) => string;
}

export const CONTINUITY_PROMISES: Promise3[] = [
  {
    id: 'data',
    title: 'Your data back',
    text: () =>
      'Every institution can ask for a full export of its data at any time, and gets one automatically if iGARO shuts down. It covers its holders, its credentials with the signed files, its history and its public keys. It never contains private signing keys or passwords. It goes only to the institution’s named contact.',
  },
  {
    id: 'keys',
    title: 'Keys stay public',
    text: (years) =>
      `The public keys that check an institution’s signatures stay published at the same address for at least ${years} years. We will also keep copies in public archives that do not need iGARO, with no end date; the archive folder is published before any institution leaves. Private signing keys are destroyed once the final status list is signed and timestamped, and the last database backups holding them are pruned within about eight weeks.`,
  },
  {
    id: 'status',
    title: 'A final status list',
    text: () =>
      'When iGARO shuts down, or an institution leaves, we publish one signed and timestamped list of every credential’s final status. It holds credential numbers, statuses, dates and fingerprints, and no personal data: no names, photos or emails. The verify tool can read it, so a revoked credential still shows as revoked after iGARO is gone.',
  },
];

export const CHECK_INTRO =
  'You need three files: the credential file (the holder has it, or the institution exported it), the institution’s final status list with its signature file, and the platform keys file. Then run the free verify tool:';

export const CHECK_COMMAND = `node tools/verify-cli/dist/bin.js credential.json \\
  --status-snapshot igaro-status-INSTITUTION-TIME.json \\
  --platform-keys platform-keys.json \\
  --expect-sha256 FINGERPRINT_FROM_THE_README`;

export const CHECK_POINTS: string[] = [
  '--status-snapshot is the final status list. Its signature file, with the same name ending in .sig.json, must sit next to it.',
  '--platform-keys is the file of public keys that iGARO uses to sign status lists.',
  '--expect-sha256 is the list’s fingerprint, written in the README of the institution’s folder in the public source repository. The tool refuses any other list. Only trust the list whose fingerprint matches that README.',
  'The tool makes no calls to iGARO. It does not check the timestamp itself: for that, use the standard OpenTimestamps tool on the file ending in .ots.',
];
