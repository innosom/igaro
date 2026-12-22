// institution.keys_destroyed audit entry (T-123, ADR 0075 D12, ADR 0078 M2). An operator command, not an HTTP route:
// deploy/continuity-snapshot.sh calls it (through keys-destroyed-cli.ts) right after `destroy-keys` has set the private-key
// envelopes to NULL. It writes ONE entry `institution.keys_destroyed {kids}` to that institution's hash-chained audit log,
// under the same per-institution advisory lock every audit write takes, so the chain never forks.
//
// It records a fact the database already holds; it never trusts the caller's list alone. It refuses unless
//   - the institution exists and has its FINAL continuity snapshot (the same precondition as the destruction function),
//   - every kid belongs to the institution, is not ACTIVE, and its encrypted_private_key IS NULL (really destroyed).
// A repeat call for kids that are already recorded writes nothing. Entries carry kids (public identifiers) only: never key
// material, a fingerprint or a token. It runs as the API's own login (igaro_app: RLS and the append-only audit grants apply).
import type { PoolClient } from 'pg';
import { appendAudit } from './audit.js';
import type { Db } from './db.js';

export const KID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])$/;
export const MAX_KIDS = 100;

export type KeysDestroyedRefusal =
  | 'INVALID_SLUG'
  | 'INVALID_KIDS'
  | 'INVALID_REASON'
  | 'INVALID_INCIDENT'
  | 'INSTITUTION_NOT_FOUND'
  | 'NO_FINAL_SNAPSHOT'
  | 'KEY_NOT_FOUND'
  | 'KEY_ACTIVE'
  | 'KEY_NOT_DESTROYED';

/** Fixed code, no values: the message never echoes what the operator typed. */
export class KeysDestroyedRefusedError extends Error {
  constructor(readonly code: KeysDestroyedRefusal) {
    super(code);
    this.name = 'KeysDestroyedRefusedError';
  }
}

export interface KeysDestroyedResult {
  /** False when every kid was already recorded (nothing written). */
  recorded: boolean;
  institutionId: string;
  kids: string[];
  /** Position of the new audit entry (absent when nothing was written). */
  auditSeq?: string;
}

/** Split "a,b, c" into sorted unique kids; refuses empty lists, bad formats and more than MAX_KIDS. */
export function parseKids(raw: string | readonly string[]): string[] {
  const list = (typeof raw === 'string' ? raw.split(',') : [...raw]).map((s) => s.trim()).filter((s) => s !== '');
  if (list.length === 0 || list.length > MAX_KIDS || list.some((k) => !KID_RE.test(k))) throw new KeysDestroyedRefusedError('INVALID_KIDS');
  return [...new Set(list)].sort();
}

export interface RetireAtExitResult {
  /** False when no key was ACTIVE (nothing written): the institution already has zero ACTIVE keys. */
  retired: boolean;
  institutionId: string;
  kids: string[];
  auditSeq?: string;
}

/**
 * The supported, audited way to retire an institution's last ACTIVE key at exit (T-126 M1, ADR 0081). `markCompromised` must not
 * be used for this: it creates a replacement ACTIVE key and, after exit, is refused. This needs the institution's FINAL snapshot
 * (so a live institution can never lose its signing key this way), sets every ACTIVE key to RETIRED and writes ONE entry
 * `institution.keys_retired_at_exit {kids}` (actor null: an operator command) in the same transaction, under the audit lock.
 * Repeating it with no ACTIVE key left writes nothing. It does not touch key material; `destroy-keys` does that afterwards.
 */
export async function retireKeysAtExit(db: Db, input: { slug: string }): Promise<RetireAtExitResult> {
  if (!SLUG_RE.test(input.slug)) throw new KeysDestroyedRefusedError('INVALID_SLUG');
  return db.withLookup({ 'app.institution_slug': input.slug }, async (c: PoolClient) => {
    const inst = (await c.query<{ id: string }>(`SELECT id FROM institutions WHERE slug = $1`, [input.slug])).rows[0];
    if (!inst) throw new KeysDestroyedRefusedError('INSTITUTION_NOT_FOUND');
    await c.query(`SELECT set_config('app.institution_id', $1, true)`, [inst.id]);
    // Same lock as every key change (rotate, markCompromised), then the audit lock inside appendAudit.
    await c.query(`SELECT 1 FROM institutions WHERE id = $1 FOR UPDATE`, [inst.id]);
    const fin = await c.query(`SELECT 1 FROM continuity_snapshots WHERE institution_id = $1 AND final`, [inst.id]);
    if (!fin.rowCount) throw new KeysDestroyedRefusedError('NO_FINAL_SNAPSHOT');
    const upd = await c.query<{ kid: string }>(
      `UPDATE institution_keys SET status = 'RETIRED', retired_at = now()
        WHERE institution_id = $1 AND status = 'ACTIVE' RETURNING kid`,
      [inst.id],
    );
    const kids = upd.rows.map((r) => r.kid).sort();
    if (kids.length === 0) return { retired: false, institutionId: inst.id, kids };
    const entry = await appendAudit(c, {
      institutionId: inst.id,
      actorId: null,
      action: 'institution.keys_retired_at_exit',
      targetType: 'institution',
      targetId: inst.id,
      metadata: { kids },
    });
    return { retired: true, institutionId: inst.id, kids, auditSeq: String(entry.seq) };
  });
}

export const INCIDENT_RE = /^[A-Za-z0-9._-]{1,64}$/;
export const MAX_REASON = 500;

export interface CompromisedAfterExitResult {
  /** False when the key was already COMPROMISED (nothing written). */
  changed: boolean;
  institutionId: string;
  kid: string;
  auditSeq?: string;
}

/**
 * Mark a RETIRED key COMPROMISED after an institution has left (T-131, ADR 0085 decision 2). The institution admin cannot do this
 * (`markCompromised` answers 409 INSTITUTION_LEFT); this is the audited operator path. It never touches key material (works with
 * destroyed envelopes), creates NO replacement key, and writes ONE entry `key.compromised_after_exit` (actor null) in the same
 * transaction, under the institution row lock and the audit lock. Already COMPROMISED: nothing written.
 */
export async function markCompromisedAfterExit(
  db: Db,
  input: { slug: string; kid: string; reason: string; incident: string },
): Promise<CompromisedAfterExitResult> {
  if (!SLUG_RE.test(input.slug)) throw new KeysDestroyedRefusedError('INVALID_SLUG');
  if (!KID_RE.test(input.kid)) throw new KeysDestroyedRefusedError('INVALID_KIDS');
  const reason = input.reason.trim();
  if (reason.length < 1 || reason.length > MAX_REASON) throw new KeysDestroyedRefusedError('INVALID_REASON');
  if (!INCIDENT_RE.test(input.incident)) throw new KeysDestroyedRefusedError('INVALID_INCIDENT');
  return db.withLookup({ 'app.institution_slug': input.slug }, async (c: PoolClient) => {
    const inst = (await c.query<{ id: string }>(`SELECT id FROM institutions WHERE slug = $1`, [input.slug])).rows[0];
    if (!inst) throw new KeysDestroyedRefusedError('INSTITUTION_NOT_FOUND');
    await c.query(`SELECT set_config('app.institution_id', $1, true)`, [inst.id]);
    await c.query(`SELECT 1 FROM institutions WHERE id = $1 FOR UPDATE`, [inst.id]);
    const fin = await c.query(`SELECT 1 FROM continuity_snapshots WHERE institution_id = $1 AND final`, [inst.id]);
    if (!fin.rowCount) throw new KeysDestroyedRefusedError('NO_FINAL_SNAPSHOT');
    const key = (
      await c.query<{ status: string }>(`SELECT status::text AS status FROM institution_keys WHERE institution_id = $1 AND kid = $2`, [inst.id, input.kid])
    ).rows[0];
    if (!key) throw new KeysDestroyedRefusedError('KEY_NOT_FOUND');
    if (key.status === 'COMPROMISED') return { changed: false, institutionId: inst.id, kid: input.kid };
    if (key.status === 'ACTIVE') throw new KeysDestroyedRefusedError('KEY_ACTIVE');
    await c.query(
      `UPDATE institution_keys SET status = 'COMPROMISED', retired_at = COALESCE(retired_at, now()) WHERE institution_id = $1 AND kid = $2`,
      [inst.id, input.kid],
    );
    const entry = await appendAudit(c, {
      institutionId: inst.id,
      actorId: null,
      action: 'key.compromised_after_exit',
      targetType: 'institution_key',
      targetId: input.kid,
      metadata: { kid: input.kid, previousStatus: key.status, reason, incident: input.incident },
    });
    return { changed: true, institutionId: inst.id, kid: input.kid, auditSeq: String(entry.seq) };
  });
}

export async function recordKeysDestroyed(
  db: Db,
  /** `kids`: the kids the destruction printed. `allDestroyed`: instead, every kid of the institution whose envelope is NULL. */
  input: { slug: string; kids?: readonly string[]; allDestroyed?: boolean },
): Promise<KeysDestroyedResult> {
  if (!SLUG_RE.test(input.slug)) throw new KeysDestroyedRefusedError('INVALID_SLUG');
  if ((input.kids === undefined) === (input.allDestroyed !== true)) throw new KeysDestroyedRefusedError('INVALID_KIDS'); // exactly one of the two
  let kids = input.kids === undefined ? [] : parseKids(input.kids);
  // withLookup carries only the narrow slug lookup; the tenant scope is then set from the row found (same as keys.json).
  return db.withLookup({ 'app.institution_slug': input.slug }, async (c: PoolClient) => {
    const inst = (await c.query<{ id: string }>(`SELECT id FROM institutions WHERE slug = $1`, [input.slug])).rows[0];
    if (!inst) throw new KeysDestroyedRefusedError('INSTITUTION_NOT_FOUND');
    await c.query(`SELECT set_config('app.institution_id', $1, true)`, [inst.id]);
    const fin = await c.query(`SELECT 1 FROM continuity_snapshots WHERE institution_id = $1 AND final`, [inst.id]);
    if (!fin.rowCount) throw new KeysDestroyedRefusedError('NO_FINAL_SNAPSHOT');
    if (input.allDestroyed === true) {
      const all = await c.query<{ kid: string }>(
        `SELECT kid FROM institution_keys WHERE institution_id = $1 AND encrypted_private_key IS NULL AND status <> 'ACTIVE' ORDER BY kid`,
        [inst.id],
      );
      kids = all.rows.map((r) => r.kid);
      if (kids.length === 0) throw new KeysDestroyedRefusedError('KEY_NOT_DESTROYED');
    }
    const rows = (
      await c.query<{ kid: string; status: string; destroyed: boolean }>(
        `SELECT kid, status::text AS status, (encrypted_private_key IS NULL) AS destroyed
           FROM institution_keys WHERE institution_id = $1 AND kid = ANY($2::text[])`,
        [inst.id, kids],
      )
    ).rows;
    const byKid = new Map(rows.map((r) => [r.kid, r]));
    for (const kid of kids) {
      const k = byKid.get(kid);
      if (!k) throw new KeysDestroyedRefusedError('KEY_NOT_FOUND');
      if (k.status === 'ACTIVE') throw new KeysDestroyedRefusedError('KEY_ACTIVE');
      if (!k.destroyed) throw new KeysDestroyedRefusedError('KEY_NOT_DESTROYED');
    }
    // Lock first (appendAudit takes the same lock), then look for an earlier entry, so two concurrent calls cannot both write.
    await c.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`igaro.audit:${inst.id}`]);
    const prior = await c.query<{ kids: string[] }>(
      `SELECT ARRAY(SELECT jsonb_array_elements_text(metadata -> 'kids')) AS kids
         FROM audit_logs WHERE institution_id = $1 AND action = 'institution.keys_destroyed'`,
      [inst.id],
    );
    const done = new Set(prior.rows.flatMap((r) => r.kids));
    if (kids.every((k) => done.has(k))) return { recorded: false, institutionId: inst.id, kids };
    const entry = await appendAudit(c, {
      institutionId: inst.id,
      actorId: null, // an operator command, not a user session
      action: 'institution.keys_destroyed',
      targetType: 'institution',
      targetId: inst.id,
      metadata: { kids },
    });
    return { recorded: true, institutionId: inst.id, kids, auditSeq: String(entry.seq) };
  });
}
