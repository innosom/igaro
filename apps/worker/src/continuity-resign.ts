// Re-sign an existing FINAL status list under a new platform key (T-132, ADR 0085 decision 3, ADR 0075 D12).
//
// Used after the platform head key leaked (before shutdown): every published final list is signed by it and now fails in the verify
// CLI. Only the `.sig.json` changes. Per institution, in this order, and nothing is written until every check has passed:
//   1. the FINAL row exists (DRILL rows are never selected: the query names `final`);
//   2. the stored snapshot file's SHA-256 equals the row's `snapshot_sha256`, and its bytes are exact `igaro.status-snapshot.v1`
//      for this institution, final, at the file name its own `asOf` gives;
//   3. the stored `.sig.json` parses as `igaro.status-snapshot.sig.v1` over that SHA-256 and names `--previous-signer`. If it names the
//      current key instead, it counts as "already re-signed" only when the saved old signature proves it (T-134) and it verifies.
// Then: copy the old signature to `<base>.sig.<previous kid>.json` (kept, never published), and write the new `.sig.json` with the
// CURRENT head key over the same message. The snapshot bytes, the `.ots`, the SHA-256, the append-only row (its `signer_kid` stays
// the original signer) and the one-final rule are untouched. The worker holds no institution key and needs no write grant.
//
// Logs carry institution and snapshot ids, kids and the snapshot SHA-256 only: never a key, an envelope or a signature.
import { createPublicKey } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { Logger } from 'pino';
import {
  parseSnapshotSignatureBytes,
  parseStatusSnapshotBytes,
  signStatusSnapshot,
  snapshotSha256,
  snapshotSignatureBytes,
  statusSnapshotFileNames,
  verifyStatusSnapshotSignature,
} from '@igaro/core';
import type { HeadSigner } from './audit-head.js';
import type { WorkerObjectStorage } from './card-storage.js';

const SLUG = /^[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])$/;
const KID = /^[A-Za-z0-9_-]{1,64}$/;
const SNAPSHOT_FILE = /^igaro-status-[a-z0-9-]+-\d{8}T\d{6}Z\.json$/;
const MAX_FILE = 64 * 1024 * 1024;

export class ResignUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ResignUsageError';
  }
}

export interface ResignArgs {
  institution?: string;
  all: boolean;
  previousSigner: string;
}

export const RESIGN_USAGE = `Usage: continuity-snapshot --resign (--institution <slug> | --all) --previous-signer <kid>
  Re-signs the existing FINAL status list(s) with the current platform key (AUDIT_HEAD_KEY_ID). --previous-signer is the kid of the
  leaked key that signed them. Only the .sig.json changes; the old one is kept as <name>.sig.<kid>.json. DRILL lists are never touched.`;

export function parseResignArgs(argv: readonly string[]): ResignArgs {
  let institution: string | undefined;
  let all = false;
  let resign = false;
  let previousSigner: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--resign') resign = true;
    else if (a === '--all') all = true;
    else if (a === '--institution' || a === '--previous-signer') {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith('--')) throw new ResignUsageError(`${a} needs a value`);
      i += 1;
      if (a === '--institution') institution = v;
      else previousSigner = v;
    } else throw new ResignUsageError(`unknown option: ${String(a).slice(0, 40)}`);
  }
  if (!resign) throw new ResignUsageError('--resign is required');
  if (previousSigner === undefined) throw new ResignUsageError('--previous-signer <kid> is required');
  if (!KID.test(previousSigner)) throw new ResignUsageError('--previous-signer must be a key id (letters, digits, _ and -, up to 64)');
  if (all && institution !== undefined) throw new ResignUsageError('use either --all or --institution, not both');
  if (!all && institution === undefined) throw new ResignUsageError('give --institution <slug> or --all');
  if (institution !== undefined && !SLUG.test(institution)) throw new ResignUsageError('--institution must be a slug (lowercase letters, digits, hyphens)');
  return { ...(institution !== undefined ? { institution } : {}), all, previousSigner };
}

export type ResignRefusal =
  | 'SAME_KEY'
  | 'SIGNER_COMPROMISED'
  | 'NOT_FOUND'
  | 'NO_FINAL'
  | 'FILES_MISSING'
  | 'SHA_MISMATCH'
  | 'BAD_SNAPSHOT'
  | 'BAD_SIGNATURE_FILE'
  | 'PREVIOUS_SIGNER_MISMATCH'
  | 'BACKUP_CONFLICT';

export interface ResignResult {
  slug: string;
  institutionId: string;
  outcome: 'resigned' | 'already_resigned' | 'not_proven' | 'skipped_no_final' | 'refused';
  refusal?: ResignRefusal;
  /** Plain-language reason for `not_proven` (only the operator's own --previous-signer is echoed, nothing from stored files). */
  message?: string;
  snapshotId?: string;
  snapshotSha256?: string;
}

export interface ResignDeps {
  /** Pool whose login is igaro_worker (or the owner with assumeRole in tests): it lists institutions and reads the register. */
  pool: Pool;
  /** The CURRENT platform head key. */
  signer: HeadSigner;
  storage: WorkerObjectStorage;
  logger: Logger;
  assumeRole?: string;
  /** Kids marked COMPROMISED in AUDIT_HEAD_KEYS_META. If the current signer is one of them the command refuses before reading anything. */
  compromisedKids?: ReadonlySet<string>;
}

async function platformRead<T>(deps: ResignDeps, fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const c = await deps.pool.connect();
  try {
    await c.query('BEGIN READ ONLY');
    if (deps.assumeRole) {
      if (!/^[a-z_][a-z0-9_]*$/.test(deps.assumeRole)) throw new Error('invalid role name');
      await c.query(`SET LOCAL ROLE ${deps.assumeRole}`);
    }
    await c.query(`SELECT set_config('app.is_platform_admin', 'true', true)`);
    const out = await fn(c);
    await c.query('COMMIT');
    return out;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    c.release();
  }
}

interface FinalRow { id: string; snapshot_sha256: string; storage_prefix: string }

export async function resignFinalSnapshots(deps: ResignDeps, args: ResignArgs): Promise<ResignResult[]> {
  // A key declared COMPROMISED must never sign a list: refuse before the database or storage is touched.
  if (deps.compromisedKids?.has(deps.signer.kid)) {
    return [{ slug: args.institution ?? '*', institutionId: '', outcome: 'refused', refusal: 'SIGNER_COMPROMISED' }];
  }
  // Re-signing with the leaked key is pointless, and the same kid would also make "already re-signed" ambiguous.
  if (deps.signer.kid === args.previousSigner) {
    return [{ slug: args.institution ?? '*', institutionId: '', outcome: 'refused', refusal: 'SAME_KEY' }];
  }
  const targets = await platformRead(deps, async (c) => {
    const inst = args.all
      ? await c.query<{ id: string; slug: string }>('SELECT id, slug FROM institutions ORDER BY slug')
      : await c.query<{ id: string; slug: string }>('SELECT id, slug FROM institutions WHERE slug = $1', [args.institution]);
    const out: { id: string; slug: string; row: FinalRow | undefined }[] = [];
    for (const i of inst.rows) {
      const f = await c.query<FinalRow>(
        'SELECT id, snapshot_sha256, storage_prefix FROM continuity_snapshots WHERE institution_id = $1 AND final',
        [i.id],
      );
      out.push({ ...i, row: f.rows[0] });
    }
    return out;
  });
  if (!args.all && targets.length === 0) {
    return [{ slug: args.institution as string, institutionId: '', outcome: 'refused', refusal: 'NOT_FOUND' }];
  }
  const results: ResignResult[] = [];
  for (const t of targets) {
    if (!t.row) {
      // --all walks every institution: those without a final list have nothing to re-sign. A named one is an error.
      results.push(
        args.all
          ? { slug: t.slug, institutionId: t.id, outcome: 'skipped_no_final' }
          : { slug: t.slug, institutionId: t.id, outcome: 'refused', refusal: 'NO_FINAL' },
      );
      continue;
    }
    results.push(await resignOne(deps, args, t.id, t.slug, t.row));
  }
  return results;
}

async function resignOne(deps: ResignDeps, args: ResignArgs, institutionId: string, slug: string, row: FinalRow): Promise<ResignResult> {
  const { storage, logger } = deps;
  const base = { slug, institutionId, snapshotId: row.id, snapshotSha256: row.snapshot_sha256 };
  const refuse = (refusal: ResignRefusal): ResignResult => {
    logger.warn({ institutionId, snapshotId: row.id, refusal }, 'continuity resign refused, nothing written');
    return { ...base, outcome: 'refused', refusal };
  };

  // Checks first: nothing is written until all of them pass.
  const prefix = row.storage_prefix;
  const listed = (await storage.list(prefix)).filter((k) => k.startsWith(prefix) && SNAPSHOT_FILE.test(k.slice(prefix.length)));
  if (listed.length !== 1) return refuse('FILES_MISSING');
  const snapKey = listed[0] as string;
  const snapName = snapKey.slice(prefix.length);
  const snapBytes = await storage.get(snapKey, MAX_FILE);
  if (!snapBytes) return refuse('FILES_MISSING');
  if (snapshotSha256(snapBytes) !== row.snapshot_sha256) return refuse('SHA_MISMATCH');

  let body: ReturnType<typeof parseStatusSnapshotBytes>;
  try {
    body = parseStatusSnapshotBytes(snapBytes);
  } catch {
    return refuse('BAD_SNAPSHOT');
  }
  if (
    !body.final ||
    body.reason === 'DRILL' ||
    body.snapshotId !== row.id ||
    body.institution.id !== institutionId ||
    body.institution.slug !== slug ||
    statusSnapshotFileNames(body.institution.slug, body.asOf).snapshot !== snapName
  ) {
    return refuse('BAD_SNAPSHOT');
  }
  const names = statusSnapshotFileNames(slug, body.asOf);
  const sigKey = prefix + names.signature;
  const sigBytes = await storage.get(sigKey, 64 * 1024);
  if (!sigBytes) return refuse('FILES_MISSING');
  let oldSig: ReturnType<typeof parseSnapshotSignatureBytes>;
  try {
    oldSig = parseSnapshotSignatureBytes(sigBytes);
  } catch {
    return refuse('BAD_SIGNATURE_FILE');
  }
  if (oldSig.snapshotSha256 !== row.snapshot_sha256) return refuse('BAD_SIGNATURE_FILE');
  const backupKey = `${prefix}${names.signature.slice(0, -'.sig.json'.length)}.sig.${args.previousSigner}.json`;
  const existingBackup = await storage.get(backupKey, 64 * 1024);
  if (oldSig.signerKid === deps.signer.kid) {
    // Signed by the key this worker holds now. Say "already re-signed" only with proof: the saved copy of the old signature must
    // exist, name --previous-signer and cover the same snapshot SHA-256. Otherwise (mistyped --previous-signer while still on the
    // leaked key, or a list first signed by the new key) nothing is written and the operator is told so.
    let proven = false;
    if (existingBackup) {
      try {
        const saved = parseSnapshotSignatureBytes(existingBackup);
        proven = saved.signerKid === args.previousSigner && saved.snapshotSha256 === row.snapshot_sha256;
      } catch {
        proven = false;
      }
    }
    if (proven) {
      // The published signature must also check out under the current key; otherwise "already re-signed" would hide a damaged file.
      let key: ReturnType<HeadSigner['load']> | undefined = deps.signer.load();
      let valid = false;
      try {
        valid = verifyStatusSnapshotSignature(snapBytes, oldSig, createPublicKey(key));
      } finally {
        key = undefined;
      }
      if (!valid) return refuse('BAD_SIGNATURE_FILE');
      logger.info({ institutionId, snapshotId: row.id, kid: deps.signer.kid }, 'continuity list already re-signed (saved earlier signature found)');
      return { ...base, outcome: 'already_resigned' };
    }
    logger.warn({ institutionId, snapshotId: row.id, kid: deps.signer.kid }, 'continuity list signed by the current key, no proof of an earlier signature');
    return {
      ...base,
      outcome: 'not_proven',
      message: `signed by the key this worker uses now; no earlier signature by ${args.previousSigner} was found: check --previous-signer and that the worker has the NEW key`,
    };
  }
  if (oldSig.signerKid !== args.previousSigner) return refuse('PREVIOUS_SIGNER_MISMATCH');

  // A copy already there (an interrupted earlier run) must be the same bytes; anything else is never overwritten.
  if (existingBackup && !existingBackup.equals(sigBytes)) return refuse('BACKUP_CONFLICT');

  // Sign with the current head key (dropped at the end of this block, never cached) and check it before writing.
  let newBytes: Buffer;
  {
    let key: ReturnType<HeadSigner['load']> | undefined = deps.signer.load();
    try {
      const sig = signStatusSnapshot(snapBytes, key, deps.signer.kid);
      if (!verifyStatusSnapshotSignature(snapBytes, sig, createPublicKey(key))) throw new Error('new signature failed its own check');
      newBytes = snapshotSignatureBytes(sig);
    } finally {
      key = undefined;
    }
  }

  if (!existingBackup) await storage.put(backupKey, sigBytes, 'application/json');
  await storage.put(sigKey, newBytes, 'application/json');
  logger.info(
    { institutionId, snapshotId: row.id, previousKid: args.previousSigner, newKid: deps.signer.kid, snapshotSha256: row.snapshot_sha256 },
    'continuity list re-signed',
  );
  return { ...base, outcome: 'resigned' };
}
