// Rate limits for the holder features (T-082, ADR 0056). Fixed windows in Postgres (ADR 0040), shared by every API
// instance; they fail closed (503) when the counters are unreachable. Keys are hashes of ids, never raw values.
import { createHash } from 'node:crypto';
import type { Db } from './db.js';
import { RateLimitedError } from './errors.js';
import { PgRateLimiter } from './rate-limit.js';

export interface WindowLimit {
  max: number;
  windowSeconds: number;
}

export interface HolderLimits {
  /** "Send a new link": per credential. */
  linkPerCredential: WindowLimit;
  /** "Send a new link": per institution (single-credential endpoint). */
  linkPerInstitution: WindowLimit;
  /** Creating bulk jobs (issue, new links): per institution. */
  bulkJobs: WindowLimit;
  /** holders export.csv: per institution. */
  exports: WindowLimit;
}

export const DEFAULT_HOLDER_LIMITS: HolderLimits = {
  linkPerCredential: { max: 3, windowSeconds: 3600 },
  linkPerInstitution: { max: 60, windowSeconds: 3600 },
  bulkJobs: { max: 20, windowSeconds: 3600 },
  exports: { max: 20, windowSeconds: 3600 },
};

const h = (s: string): string => createHash('sha256').update(s).digest('hex');

export class HolderLimiters {
  private readonly credential: PgRateLimiter;
  private readonly institution: PgRateLimiter;
  private readonly bulk: PgRateLimiter;
  private readonly exp: PgRateLimiter;

  constructor(db: Db, overrides: Partial<HolderLimits> = {}) {
    const l = { ...DEFAULT_HOLDER_LIMITS, ...overrides };
    const mk = (family: string, w: WindowLimit) => new PgRateLimiter({ db, family, max: w.max, windowSeconds: w.windowSeconds, onError: 'closed' });
    this.credential = mk('holder-link-credential', l.linkPerCredential);
    this.institution = mk('holder-link-institution', l.linkPerInstitution);
    this.bulk = mk('holder-bulk', l.bulkJobs);
    this.exp = mk('holder-export', l.exports);
  }

  private static async take(l: PgRateLimiter, key: string): Promise<void> {
    const wait = await l.consume(h(key));
    if (wait > 0) throw new RateLimitedError(wait);
  }

  /** Throws RateLimitedError (429) when the credential has had its links this window. */
  linkForCredential(institutionId: string, credentialId: string): Promise<void> {
    return HolderLimiters.take(this.credential, `${institutionId}:${credentialId}`);
  }
  linkForInstitution(institutionId: string): Promise<void> {
    return HolderLimiters.take(this.institution, institutionId);
  }
  bulkJob(institutionId: string): Promise<void> {
    return HolderLimiters.take(this.bulk, institutionId);
  }
  exportCsv(institutionId: string): Promise<void> {
    return HolderLimiters.take(this.exp, institutionId);
  }
}
