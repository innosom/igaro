// institution.export consumer (T-123, ADR 0075 D2, ADR 0080). Builds the institution's full export ZIP.
//
// The worker has no table grants for this data. It drives the API's service-authenticated internal routes
// (POST /internal/export/start and /internal/export/page): the API reads every row inside the institution's tenant scope and
// only after it has found the Platform Admin's `institution.export_requested` audit entry for this export id. The ZIP is
// written to the private bucket under exports/<institution>/<export>/ and `status.json` is written LAST, so the API reports
// READY only once the ZIP object exists.
//
// Content (D2): manifest.json, holders.jsonl, photos/, credentials.jsonl (each line carries credentialJson in the public
// credential.json shape), credential-events.jsonl, audit-log.jsonl (no IP hashes), audit-heads.jsonl, credential-types.json,
// keys.json (public keys only) and the institution's FINAL status snapshot files. Every line is built from an explicit
// allow-list, so a field the API adds later never reaches the file by accident. Never in it: private keys or envelopes,
// verification tokens, holder tokens or their hashes, session/invite/reset tokens, password hashes, verification logs, IP
// hashes, DRILL snapshots. Logs carry ids, counts and fixed codes only.
import { createHash } from 'node:crypto';
import type { Logger } from 'pino';
import type { WorkerObjectStorage } from './card-storage.js';
import {
  EXPORT_RETENTION_SECONDS,
  exportStorageKeys,
  parseInstitutionExportJobData,
  type ExportStatusFile,
  type InstitutionExportJob,
} from './institution-export-job.js';
import { writeZip, ZIP_MAX_ENTRIES, type ZipFileInput } from './zip-writer.js';

export const EXPORT_SCHEMA_VERSION = 'igaro.institution-export.v1';
export const EXPORT_PAGE_SIZE = 500;
const MAX_PHOTO_BYTES = 10 * 1024 * 1024;
/**
 * Memory cap (ADR 0081). Rows read and files added both count (rows are held while the file is built, so the count is a
 * deliberately pessimistic estimate of peak memory); the job refuses with EXPORT_TOO_LARGE as soon as it is passed.
 */
export const EXPORT_MAX_BYTES = 256 * 1024 * 1024;
const MAX_PAGES = 100_000;

export type ExportSection = 'holders' | 'credentials' | 'credentialEvents' | 'auditLog' | 'auditHeads' | 'credentialTypes' | 'keys';
export const EXPORT_SECTIONS: readonly ExportSection[] = [
  'holders',
  'credentials',
  'credentialEvents',
  'auditLog',
  'auditHeads',
  'credentialTypes',
  'keys',
];

export interface ExportStartResponse {
  institution: { id: string; slug: string; name: string };
  /** Only the institution's FINAL snapshot (never a DRILL). Null when it has none. */
  finalSnapshot: { prefix: string; snapshotSha256: string; asOf: string } | null;
}
export interface ExportPageResponse {
  rows: Record<string, unknown>[];
  next: string | null;
}

export interface InstitutionExportApi {
  start(job: InstitutionExportJob): Promise<ExportStartResponse>;
  page(job: InstitutionExportJob, section: ExportSection, after: string | null, limit: number): Promise<ExportPageResponse>;
}

/** Generic on purpose: response bodies and URLs are never part of the message. */
export class ExportApiError extends Error {
  constructor(readonly status: number) {
    super(`export api call failed (${status})`);
    this.name = 'ExportApiError';
  }
}

/** A refusal that a retry cannot fix. The job records FAILED with this code and ends. */
export class ExportRefusedError extends Error {
  constructor(readonly code: 'EXPORT_TOO_LARGE' | 'EXPORT_INVALID_DATA' | 'EXPORT_NOT_FOUND') {
    super(code);
    this.name = 'ExportRefusedError';
  }
}

/** Calls the API's internal export endpoints with the shared secret (same transport rules as the import client). */
export class HttpInstitutionExportApi implements InstitutionExportApi {
  constructor(private readonly opts: { baseUrl: string; token: string; timeoutMs?: number; fetchImpl?: typeof fetch }) {}

  private async post<T>(path: string, body: object): Promise<T> {
    const f = this.opts.fetchImpl ?? fetch;
    let res: Response;
    try {
      res = await f(`${this.opts.baseUrl.replace(/\/+$/, '')}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${this.opts.token}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.opts.timeoutMs ?? 120_000),
      });
    } catch {
      throw new ExportApiError(0); // network error or timeout; never echo the cause (it can embed the URL)
    }
    if (!res.ok) {
      await res.arrayBuffer().catch(() => undefined);
      throw new ExportApiError(res.status);
    }
    return (await res.json()) as T;
  }

  start(job: InstitutionExportJob): Promise<ExportStartResponse> {
    return this.post('/internal/export/start', { institutionId: job.institutionId, exportId: job.exportId });
  }
  page(job: InstitutionExportJob, section: ExportSection, after: string | null, limit: number): Promise<ExportPageResponse> {
    return this.post('/internal/export/page', { institutionId: job.institutionId, exportId: job.exportId, section, after, limit });
  }
}

export interface InstitutionExportDeps {
  api: InstitutionExportApi;
  storage: WorkerObjectStorage;
  logger: Logger;
  now?: () => Date;
  /** Largest export built, by the budget above (default EXPORT_MAX_BYTES = 256 MiB). Tests lower it. */
  maxBytes?: number;
}

export type InstitutionExportOutcome = 'ready' | 'refused';

const sha256 = (b: Buffer | string): string => createHash('sha256').update(b).digest('hex');
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const compactTimestamp = (d: Date): string => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Pick exactly the listed members (missing = null). The only way a value reaches an export line. */
function pick(row: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of keys) out[k] = row[k] === undefined ? null : row[k];
  return out;
}

const jsonl = (rows: readonly object[]): Buffer => Buffer.from(rows.map((r) => JSON.stringify(r) + '\n').join(''), 'utf8');

interface Budget {
  used: number;
  readonly max: number;
}
function spend(b: Budget, bytes: number): void {
  b.used += bytes;
  if (b.used > b.max) throw new ExportRefusedError('EXPORT_TOO_LARGE');
}

async function collect(deps: InstitutionExportDeps, job: InstitutionExportJob, section: ExportSection, budget: Budget): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = [];
  let after: string | null = null;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const res: ExportPageResponse = await deps.api.page(job, section, after, EXPORT_PAGE_SIZE);
    if (!Array.isArray(res.rows)) throw new ExportRefusedError('EXPORT_INVALID_DATA');
    spend(budget, Buffer.byteLength(JSON.stringify(res.rows), 'utf8'));
    out.push(...res.rows);
    if (res.next === null || res.next === undefined) return out;
    if (typeof res.next !== 'string' || res.next === after) throw new ExportRefusedError('EXPORT_INVALID_DATA');
    after = res.next;
  }
  throw new ExportRefusedError('EXPORT_TOO_LARGE');
}

const HOLDER_FIELDS = ['id', 'fullName', 'externalId', 'email', 'group', 'archivedAt', 'erasedAt'] as const;
const CREDENTIAL_FIELDS = ['id', 'credentialNumber', 'typeCode', 'status', 'statusSince', 'issuedAt', 'expiresAt', 'supersededBy'] as const;
const CREDENTIAL_JSON_FIELDS = ['payload', 'dataHash', 'signature', 'kid', 'publicKeysUrl', 'erased'] as const;
const EVENT_FIELDS = ['id', 'credentialNumber', 'type', 'payload', 'createdAt'] as const;
const AUDIT_FIELDS = ['seq', 'actorId', 'action', 'targetType', 'targetId', 'metadata', 'createdAt', 'prevHash', 'entryHash'] as const;
const HEAD_FIELDS = ['day', 'headHash', 'signature', 'signerKid', 'otsState', 'otsProofBase64'] as const;
const TYPE_FIELDS = ['id', 'code', 'name', 'kind', 'attributeSchema', 'validityDays', 'createdAt'] as const;
const KEY_FIELDS = ['kid', 'alg', 'publicKey', 'status', 'createdAt', 'retiredAt'] as const;

const photoExt = (key: string, institutionId: string, holderId: string): 'png' | 'jpg' | null => {
  const prefix = `institutions/${institutionId}/holders/${holderId}/photo/`;
  if (!key.startsWith(prefix)) return null;
  const ext = /^[0-9a-f]{64}\.(png|jpg)$/.exec(key.slice(prefix.length))?.[1];
  return ext === 'png' || ext === 'jpg' ? ext : null;
};

/** Build the export ZIP in memory. Pure apart from the API reads and storage reads it is given. */
export async function buildInstitutionExport(
  deps: InstitutionExportDeps,
  job: InstitutionExportJob,
  generatedAt: Date,
): Promise<{ zip: Buffer; fileName: string; counts: Record<string, number> }> {
  const maxBytes = deps.maxBytes ?? EXPORT_MAX_BYTES;
  const budget: Budget = { used: 0, max: maxBytes };
  const start = await deps.api.start(job);
  const inst = start.institution;
  if (!inst || inst.id !== job.institutionId || typeof inst.slug !== 'string' || typeof inst.name !== 'string') {
    throw new ExportRefusedError('EXPORT_INVALID_DATA');
  }
  const files: ZipFileInput[] = [];
  let total = 0;
  const add = (path: string, data: Buffer, store = false): void => {
    total += data.length;
    if (files.length + 2 > ZIP_MAX_ENTRIES || total > maxBytes) throw new ExportRefusedError('EXPORT_TOO_LARGE');
    spend(budget, data.length);
    files.push({ path, data, ...(store ? { store: true } : {}) });
  };
  const counts: Record<string, number> = {};

  // holders and photos
  const holderRows = await collect(deps, job, 'holders', budget);
  const holderLines: Record<string, unknown>[] = [];
  let photos = 0;
  let photosMissing = 0;
  for (const r of holderRows) {
    const id = str(r.id);
    if (!id || !UUID.test(id)) throw new ExportRefusedError('EXPORT_INVALID_DATA');
    const erased = r.erasedAt !== null && r.erasedAt !== undefined;
    const line = pick(r, HOLDER_FIELDS);
    if (erased) for (const k of ['fullName', 'externalId', 'email', 'group']) line[k] = null; // ADR 0069: nothing personal survives
    let photo: string | null = null;
    const key = str(r.photoKey);
    const expectSha = str(r.photoSha256);
    if (!erased && key) {
      const ext = photoExt(key, job.institutionId, id);
      if (ext) {
        const bytes = await deps.storage.get(key, MAX_PHOTO_BYTES); // StorageError: transient, the job retries
        if (bytes && expectSha && sha256(bytes) === expectSha) {
          photo = `photos/${id}.${ext}`;
          add(photo, bytes, true);
          photos += 1;
        } else photosMissing += 1;
      } else photosMissing += 1;
    }
    holderLines.push({ ...line, photo });
  }
  add('holders.jsonl', jsonl(holderLines));
  counts.holders = holderLines.length;
  counts.photos = photos;
  counts.photosMissing = photosMissing;

  const creds = (await collect(deps, job, 'credentials', budget)).map((r) => {
    const cj = typeof r.credentialJson === 'object' && r.credentialJson !== null ? (r.credentialJson as Record<string, unknown>) : {};
    return { ...pick(r, CREDENTIAL_FIELDS), credentialJson: pick(cj, CREDENTIAL_JSON_FIELDS) };
  });
  add('credentials.jsonl', jsonl(creds));
  counts.credentials = creds.length;

  const events = (await collect(deps, job, 'credentialEvents', budget)).map((r) => pick(r, EVENT_FIELDS));
  add('credential-events.jsonl', jsonl(events));
  counts.credentialEvents = events.length;

  const audit = (await collect(deps, job, 'auditLog', budget)).map((r) => pick(r, AUDIT_FIELDS));
  add('audit-log.jsonl', jsonl(audit));
  counts.auditEntries = audit.length;

  const heads = (await collect(deps, job, 'auditHeads', budget)).map((r) => pick(r, HEAD_FIELDS));
  add('audit-heads.jsonl', jsonl(heads));
  counts.auditHeads = heads.length;

  const types = (await collect(deps, job, 'credentialTypes', budget)).map((r) => pick(r, TYPE_FIELDS));
  add('credential-types.json', Buffer.from(JSON.stringify(types, null, 2) + '\n', 'utf8'));
  counts.credentialTypes = types.length;

  const keys = (await collect(deps, job, 'keys', budget)).map((r) => pick(r, KEY_FIELDS));
  add('keys.json', Buffer.from(JSON.stringify({ keys }, null, 2) + '\n', 'utf8'));
  counts.keys = keys.length;

  // FINAL snapshot files only (D2): the API names the one final row; a DRILL can never be listed here.
  let snapshotFiles = 0;
  const snap = start.finalSnapshot;
  if (snap) {
    const prefix = snap.prefix;
    if (typeof prefix !== 'string' || !prefix.startsWith(`continuity/${job.institutionId}/`) || !prefix.endsWith('/') || prefix.includes('..')) {
      throw new ExportRefusedError('EXPORT_INVALID_DATA');
    }
    for (const key of await deps.storage.list(prefix)) {
      const name = key.slice(prefix.length);
      if (!key.startsWith(prefix) || !/^igaro-status-[a-z0-9-]+-\d{8}T\d{6}Z\.(json|sig\.json|json\.ots)$/.test(name)) continue;
      // A file larger than what is left of the budget is a permanent refusal, not a transient storage error to retry.
      const bytes = await deps.storage.get(key, Math.max(1, maxBytes - budget.used)).catch((e: unknown) => {
        throw e instanceof Error && e.message === 'object too large' ? new ExportRefusedError('EXPORT_TOO_LARGE') : e;
      });
      if (!bytes) throw new ExportRefusedError('EXPORT_INVALID_DATA');
      // The register row names the snapshot's SHA-256: a different file under that prefix is refused, not exported.
      if (name.endsWith('.json') && !name.endsWith('.sig.json') && sha256(bytes) !== snap.snapshotSha256) throw new ExportRefusedError('EXPORT_INVALID_DATA');
      add(`final-snapshot/${name}`, bytes);
      snapshotFiles += 1;
    }
    if (snapshotFiles === 0) throw new ExportRefusedError('EXPORT_INVALID_DATA');
  }
  counts.finalSnapshotFiles = snapshotFiles;

  const manifest = {
    schemaVersion: EXPORT_SCHEMA_VERSION,
    institution: { id: inst.id, slug: inst.slug, name: inst.name },
    generatedAt: generatedAt.toISOString(),
    files: [...files]
      .sort((a, b) => (a.path < b.path ? -1 : 1))
      .map((f) => ({ path: f.path, sha256: sha256(f.data), bytes: f.data.length })),
    counts,
  };
  const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  const fileName = `igaro-export-${inst.slug}-${compactTimestamp(generatedAt)}.zip`;
  const zip = writeZip([{ path: 'manifest.json', data: manifestBytes }, ...files], generatedAt);
  return { zip, fileName, counts };
}

async function writeStatus(storage: WorkerObjectStorage, job: InstitutionExportJob, status: ExportStatusFile): Promise<void> {
  await storage.put(exportStorageKeys(job.institutionId, job.exportId).status, Buffer.from(JSON.stringify(status), 'utf8'), 'application/json');
}

/** Remove this institution's exports that have passed their retention (they hold personal data). */
export async function purgeExpiredExports(deps: InstitutionExportDeps, institutionId: string): Promise<number> {
  const now = (deps.now?.() ?? new Date()).getTime();
  const root = `exports/${institutionId}/`;
  let purged = 0;
  for (const key of await deps.storage.list(root)) {
    if (!key.endsWith('/status.json') || !key.startsWith(root)) continue;
    const raw = await deps.storage.get(key, 64 * 1024);
    let expires = Number.NaN;
    try {
      expires = Date.parse(String((JSON.parse(raw?.toString('utf8') ?? '{}') as { expiresAt?: unknown }).expiresAt));
    } catch {
      // unreadable status: leave it alone
    }
    if (!Number.isFinite(expires) || expires > now) continue;
    const prefix = key.slice(0, key.length - 'status.json'.length);
    for (const k of await deps.storage.list(prefix)) if (k.startsWith(prefix)) await deps.storage.delete(k);
    purged += 1;
  }
  return purged;
}

/** Run one export. Throws on transient failure (pg-boss retries); a permanent refusal is recorded as FAILED and ends. */
export async function runInstitutionExport(deps: InstitutionExportDeps, raw: unknown): Promise<InstitutionExportOutcome> {
  const job = parseInstitutionExportJobData(raw);
  const now = deps.now?.() ?? new Date();
  const keys = exportStorageKeys(job.institutionId, job.exportId);
  const expiresAt = new Date(now.getTime() + EXPORT_RETENTION_SECONDS * 1000).toISOString();
  try {
    await purgeExpiredExports(deps, job.institutionId).catch(() => deps.logger.warn({ institutionId: job.institutionId }, 'export purge failed'));
    const built = await buildInstitutionExport(deps, job, now);
    await deps.storage.put(keys.zip, built.zip, 'application/zip');
    await writeStatus(deps.storage, job, {
      state: 'READY',
      fileName: built.fileName,
      sha256: sha256(built.zip),
      bytes: built.zip.length,
      counts: built.counts,
      generatedAt: now.toISOString(),
      expiresAt,
    });
    deps.logger.info({ institutionId: job.institutionId, exportId: job.exportId, bytes: built.zip.length, counts: built.counts }, 'institution export ready');
    return 'ready';
  } catch (err) {
    const refused = err instanceof ExportRefusedError ? err : err instanceof ExportApiError && err.status === 404 ? new ExportRefusedError('EXPORT_NOT_FOUND') : null;
    if (!refused) throw err;
    await writeStatus(deps.storage, job, { state: 'FAILED', code: refused.code, generatedAt: now.toISOString(), expiresAt });
    deps.logger.error({ institutionId: job.institutionId, exportId: job.exportId, code: refused.code }, 'institution export refused');
    return 'refused';
  }
}

/** Last attempt of a transient failure: tell the API the export failed so the Platform Admin stops waiting. */
export async function failInstitutionExport(deps: InstitutionExportDeps, raw: unknown): Promise<void> {
  const job = parseInstitutionExportJobData(raw);
  const now = deps.now?.() ?? new Date();
  await writeStatus(deps.storage, job, {
    state: 'FAILED',
    code: 'EXPORT_FAILED',
    generatedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + EXPORT_RETENTION_SECONDS * 1000).toISOString(),
  });
}
