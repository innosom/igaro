// Routes for credential import intake (T-043, ADR 0033). See credential-import.ts for the validation rules.
import { createHash, randomUUID } from 'node:crypto';
import multipart from '@fastify/multipart';
import type { FastifyBaseLogger, FastifyInstance, FastifyRequest } from 'fastify';
import type { PoolClient } from 'pg';
import { importStorageKeys } from '@igaro/worker/producer';
import { appendAudit } from './audit.js';
import type { AuthSession } from './auth.js';
import {
  DEFAULT_IMPORT_LIMITS,
  DEFAULT_IMPORT_RATE_LIMIT,
  fileError,
  validateRows,
  type ExistingHolder,
  type ImportLimits,
  type ImportRateLimit,
  type ImportRowData,
  resolveHeader,
  type Preview,
  type TypeInfo,
} from './credential-import.js';
import { parseAttributes, type AttributeDef } from './credential-types.js';
import { BAD_TEXT_RE } from './credentials.js';
import { isUuid, type Db, type TenantSession } from './db.js';
import { AppError, NotFoundError, RateLimitedError } from './errors.js';
import { csvCell } from './holders.js';
import { sniffImage, stripMetadata } from './image.js';
import { CsvError, decodeCsv, parseCsv } from './import-csv.js';
import { templateCsv, templateXlsx } from './import-template.js';
import { readXlsx, XlsxError } from './import-xlsx.js';
import { readZip, ZipError, type ZipEntry } from './import-zip.js';
import { assertInstitutionActive } from './institution-guard.js';
import type { ImportBatchQueue } from './notifications.js';
import { PgRateLimiter } from './rate-limit.js';
import type { ObjectStorage } from './storage.js';

const tenantScope = (req: FastifyRequest): TenantSession => {
  const s: AuthSession | null = req.session;
  if (!s || s.kind !== 'tenant') throw new AppError(403, 'FORBIDDEN', 'Insufficient role');
  return { kind: 'tenant', userId: s.userId, institutionId: s.institutionId };
};

const sha256 = (b: Buffer): string => createHash('sha256').update(b).digest('hex');
const nfc = (s: string) => s.normalize('NFC');
const JPEG_NAME = /^(.+)\.(?:jpe?g)$/i;
const BAD_TEXT_G = new RegExp(BAD_TEXT_RE.source, 'gu');

const cleanFilename = (v: unknown): string | null => {
  if (typeof v !== 'string') return null;
  const base = v.split(/[\\/]/).pop() ?? '';
  const t = base.replace(BAD_TEXT_G, '').trim().slice(0, 100);
  return t === '' ? null : t;
};

export interface ImportRoutesOptions {
  db: Db;
  storage: ObjectStorage | undefined;
  queue: ImportBatchQueue | undefined;
  limits?: Partial<ImportLimits> | undefined;
  rateLimit?: ImportRateLimit | undefined;
  log: FastifyBaseLogger;
  hashIp?: (ip: string | undefined) => string | undefined;
}

interface Upload {
  /** The uploaded spreadsheet: CSV text or an .xlsx workbook (see `kind`). The multipart field is still called "csv". */
  csv: Buffer;
  csvName: string | null;
  zip: Buffer | null;
  kind: 'csv' | 'xlsx';
}

const UNSUPPORTED_SHEET = 'Save the file as .xlsx (without macros) or as CSV; .xls, .xlsm and other formats are not accepted';

/** Decide CSV vs .xlsx from the extension AND the first bytes. Old Excel (OLE) and macro workbooks are refused. */
export function detectKind(buf: Buffer, name: string | null): 'csv' | 'xlsx' {
  const ext = /\.([A-Za-z0-9]{1,6})$/.exec(name ?? '')?.[1]?.toLowerCase() ?? '';
  const zip = buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04;
  const ole = buf.length >= 4 && buf[0] === 0xd0 && buf[1] === 0xcf && buf[2] === 0x11 && buf[3] === 0xe0;
  if (ole || ['xls', 'xlsm', 'xlsb', 'xltm', 'xltx', 'ods'].includes(ext)) throw fileError('UNSUPPORTED_SPREADSHEET', UNSUPPORTED_SHEET);
  if (ext === 'xlsx') {
    if (!zip) throw fileError('XLSX_INVALID', 'The file is not a valid .xlsx workbook');
    return 'xlsx';
  }
  if (zip) throw fileError('FILE_TYPE_MISMATCH', 'The file looks like a workbook or archive but is not named .xlsx');
  return 'csv';
}

const ROWS_TO_IMPORT = ['all', 'ready'] as const;

export function registerCredentialImport(app: FastifyInstance, o: ImportRoutesOptions): void {
  const limits: ImportLimits = { ...DEFAULT_IMPORT_LIMITS, ...o.limits };
  const rl = o.rateLimit ?? DEFAULT_IMPORT_RATE_LIMIT;
  const limiter = new PgRateLimiter({ db: o.db, family: 'import', max: rl.max, windowSeconds: rl.windowSeconds, onError: 'closed' });
  const problemsLimiter = new PgRateLimiter({ db: o.db, family: 'import-problems', max: 60, windowSeconds: 3600, onError: 'closed' });
  const ia = { preHandler: app.requireRole('INSTITUTION_ADMIN') };

  const readUpload = async (req: FastifyRequest): Promise<Upload> => {
    if (!req.isMultipart()) throw new AppError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Expected multipart/form-data');
    let csv: Buffer | undefined;
    let csvName: string | null = null;
    let zip: Buffer | null = null;
    try {
      for await (const part of req.parts()) {
        if (part.type !== 'file') throw fileError('BAD_REQUEST', 'Only file fields "csv" and "photos" are accepted');
        const buf = await part.toBuffer();
        if (part.file.truncated) throw fileError('PAYLOAD_TOO_LARGE', 'A file is too large', 413);
        if (part.fieldname === 'csv' && !csv) {
          if (buf.length > limits.maxCsvBytes) throw fileError('PAYLOAD_TOO_LARGE', 'The CSV file is too large', 413);
          csv = buf;
          csvName = cleanFilename(part.filename);
        } else if (part.fieldname === 'photos' && !zip) {
          zip = buf;
        } else throw fileError('BAD_REQUEST', 'Only file fields "csv" and "photos" are accepted, once each');
      }
    } catch (e) {
      if (e instanceof AppError) throw e;
      if ((e as { code?: string }).code === 'FST_REQ_FILE_TOO_LARGE') throw fileError('PAYLOAD_TOO_LARGE', 'A file is too large', 413);
      throw fileError('BAD_REQUEST', 'Invalid upload');
    }
    if (!csv || csv.length === 0) throw fileError('CSV_REQUIRED', 'A CSV file in the "csv" field is required');
    if (zip && zip.length > limits.maxZipBytes) throw fileError('PAYLOAD_TOO_LARGE', 'The photo archive is too large', 413);
    return { csv, csvName, zip, kind: detectKind(csv, csvName) };
  };

  /** Parse and validate everything. Reads the DB only; writes nothing. */
  const analyse = async (scope: TenantSession, up: Upload, dryRun: boolean, createMissingGroups: boolean, defaultType: string | undefined) => {
    let records: string[][];
    let formulas: ReadonlySet<string> = new Set();
    if (up.kind === 'xlsx') {
      try {
        const sheet = readXlsx(up.csv, {
          maxRecords: limits.maxRows + 1,
          maxColumns: limits.maxColumns,
          maxCellChars: limits.maxCellChars,
          maxEntries: limits.maxXlsxEntries,
          maxUncompressedBytes: limits.maxXlsxUncompressedBytes,
        });
        records = sheet.records;
        formulas = sheet.formulas;
      } catch (e) {
        if (e instanceof XlsxError) {
          throw fileError(e.code, e.message, e.code === 'XLSX_TOO_LARGE' || e.code === 'XLSX_TOO_MANY_ROWS' ? 413 : 400);
        }
        throw e;
      }
      if ([...formulas].some((k) => k.startsWith('0:'))) throw fileError('FORMULA_NOT_ALLOWED', 'Formulas are not allowed, paste values');
    } else {
      try {
        records = parseCsv(decodeCsv(up.csv), {
          maxRecords: limits.maxRows + 1,
          maxColumns: limits.maxColumns,
          maxCellChars: limits.maxCellChars,
        });
      } catch (e) {
        if (e instanceof CsvError) throw fileError(e.code, e.message, e.code === 'CSV_TOO_MANY_ROWS' ? 413 : 400);
        throw e;
      }
    }
    if (records.length < 2) throw fileError('CSV_EMPTY', 'The file needs a header and at least one row');

    // ZIP: structure and names first (nothing inflated yet).
    const photoEntries = new Map<string, ZipEntry>();
    if (up.zip) {
      try {
        for (const e of readZip(up.zip, {
          maxEntries: limits.maxZipEntries,
          maxEntryBytes: limits.maxPhotoBytes,
          maxTotalBytes: limits.maxZipUncompressedBytes,
        })) {
          const m = JPEG_NAME.exec(e.name);
          if (!m) throw fileError('ZIP_ENTRY_NOT_JPEG', 'Photos in the archive must be .jpg or .jpeg files');
          const key = nfc(m[1]!);
          if (photoEntries.has(key)) throw fileError('ZIP_DUPLICATE_ENTRY', 'The photo archive has duplicate file names');
          photoEntries.set(key, e);
        }
      } catch (e) {
        if (e instanceof ZipError) {
          const big = e.code === 'ZIP_TOO_LARGE' || e.code === 'ZIP_ENTRY_TOO_LARGE';
          throw fileError(e.code, e.message, big ? 413 : 400);
        }
        throw e;
      }
    }

    const { types, holders, groups, extIdx } = await o.db.withTenant(scope, async (c) => {
      await assertInstitutionActive(c);
      const t = await c.query<{ id: string; code: string; attribute_schema: unknown; default_group: string | null }>(
        `SELECT t.id, t.code, t.attribute_schema, g.name AS default_group
           FROM credential_types t
           LEFT JOIN holder_groups g ON g.id = t.default_group_id AND g.institution_id = t.institution_id
          WHERE t.institution_id = app_institution_id()`,
      );
      const gr = await c.query<{ name: string }>(`SELECT name FROM holder_groups WHERE institution_id = app_institution_id()`);
      const groupMap = new Map<string, string>();
      for (const r of gr.rows) groupMap.set(r.name.toLowerCase(), r.name);
      const infos: TypeInfo[] = t.rows.map((r) => {
        let defs: AttributeDef[] = [];
        try {
          defs = parseAttributes(r.attribute_schema);
        } catch {
          defs = []; // a broken stored schema surfaces per row as TYPE_SCHEMA_INVALID from buildAttributes
        }
        return { id: r.id, code: r.code, schema: r.attribute_schema, defs, defaultGroup: r.default_group };
      });
      const extIdx = resolveHeader(records[0]!, infos, defaultType !== undefined).columns.indexOf('externalId');
      const ext = extIdx < 0 ? [] : records.slice(1).map((r) => (r[extIdx] ?? '').trim()).filter((v) => v !== '' && v.length <= 100);
      const h = await c.query<{ external_id: string; full_name: string; photo_sha256: string | null; group_name: string | null; archived: boolean }>(
        `SELECT h.external_id, h.full_name, h.photo_sha256, g.name AS group_name, h.archived_at IS NOT NULL AS archived FROM credential_holders h
           LEFT JOIN holder_groups g ON g.id = h.group_id AND g.institution_id = h.institution_id
          WHERE h.institution_id = app_institution_id() AND h.external_id = ANY($1::text[])`,
        [ext],
      );
      const map = new Map<string, ExistingHolder>();
      for (const r of h.rows) {
        map.set(r.external_id, { fullName: r.full_name, hasPhoto: r.photo_sha256 !== null, groupName: r.group_name, archived: r.archived });
      }
      return { types: infos, holders: map, groups: groupMap, extIdx };
    });

    // Inflate and validate only the photos some row asks for; other entries are counted, never decoded.
    const photoValid = new Map<string, boolean>();
    if (extIdx >= 0) {
      for (const r of records.slice(1)) {
        const key = nfc((r[extIdx] ?? '').trim());
        const entry = photoEntries.get(key);
        if (!entry || photoValid.has(key)) continue;
        try {
          const bytes = entry.read();
          photoValid.set(key, sniffImage(bytes) === 'image/jpeg' && stripMetadata(bytes, 'image/jpeg') !== null);
        } catch {
          photoValid.set(key, false);
        }
      }
    }
    const photoFiles = new Map<string, string>();
    for (const [k, e] of photoEntries) photoFiles.set(k, e.name);
    const v = validateRows(
      records,
      types,
      holders,
      new Set(photoEntries.keys()),
      photoValid,
      { existing: groups, createMissing: createMissingGroups },
      { ...(defaultType !== undefined ? { defaultType } : {}), photoFiles, zipProvided: up.zip !== null, formulas },
    );
    const errorRows = v.results.filter((r) => !r.ok).length;
    const missingPhoto = v.results.filter((r) => r.status === 'NO_PHOTO').length;
    const preview: Preview = {
      dryRun,
      totalRows: v.results.length,
      validRows: v.results.length - errorRows,
      errorRows,
      counts: { rows: v.results.length, ready: v.results.length - errorRows, needFixing: errorRows - missingPhoto, missingPhoto },
      warnings: v.warnings,
      photos: { provided: photoEntries.size, matched: v.matched.size, unmatched: photoEntries.size - v.matched.size },
      groups: v.groups,
      noGroupRows: v.noGroupRows,
      createMissingGroups,
      rows: v.results,
    };
    return { preview, data: v.data, records, results: v.results };
  };

  const noStore = (reply: { header: (k: string, v: string) => unknown }) => void reply.header('Cache-Control', 'no-store');

  // Multipart is registered only in this encapsulated scope, so no other credential route accepts uploads.
  void app.register(async (sub) => {
    await sub.register(multipart, {
      limits: { fileSize: limits.maxZipBytes, files: 2, fields: 0, parts: 3, headerPairs: 20 },
    });

    sub.post('/credentials/import', ia, async (req, reply) => {
      noStore(reply);
      const scope = tenantScope(req);
      const q = (req.query ?? {}) as Record<string, unknown>;
      if (Object.keys(q).some((k) => !['dryRun', 'createMissingGroups', 'rowsToImport', 'credentialType'].includes(k))) {
        throw fileError('UNKNOWN_PROPERTY', 'Unknown query parameter');
      }
      if (q.rowsToImport !== undefined && !ROWS_TO_IMPORT.includes(q.rowsToImport as 'all')) {
        throw fileError('INVALID_ROWS_TO_IMPORT', 'rowsToImport must be all or ready');
      }
      if (q.credentialType !== undefined && (typeof q.credentialType !== 'string' || q.credentialType === '' || q.credentialType.length > 100)) {
        throw fileError('INVALID_CREDENTIAL_TYPE', 'credentialType must be a credential type code');
      }
      const rowsToImport: 'all' | 'ready' = q.rowsToImport === 'ready' ? 'ready' : 'all';
      const defaultType = q.credentialType as string | undefined;
      if (q.dryRun !== undefined && q.dryRun !== 'true' && q.dryRun !== 'false') {
        throw fileError('INVALID_DRY_RUN', 'dryRun must be true or false');
      }
      if (q.createMissingGroups !== undefined && q.createMissingGroups !== 'true' && q.createMissingGroups !== 'false') {
        throw fileError('INVALID_CREATE_MISSING_GROUPS', 'createMissingGroups must be true or false');
      }
      const dryRun = q.dryRun === 'true';
      const createMissingGroups = q.createMissingGroups === 'true';

      const wait = await limiter.consume(scope.institutionId);
      if (wait > 0) throw new RateLimitedError(wait);
      if (!dryRun && !o.storage) throw new AppError(503, 'STORAGE_UNAVAILABLE', 'File storage is not available');
      // Refuse before reading the body when the institution cannot issue.
      await o.db.withTenant(scope, assertInstitutionActive);

      const up = await readUpload(req);
      const { preview, data, records, results } = await analyse(scope, up, dryRun, createMissingGroups, defaultType);
      preview.rowsToImport = rowsToImport;

      if (dryRun) {
        o.log.info(
          { event: 'import.dry_run', actorId: scope.userId, institutionId: scope.institutionId, rows: preview.totalRows, errorRows: preview.errorRows },
          'import dry run',
        );
        return reply.status(200).send(preview);
      }
      if (rowsToImport === 'all' && preview.errorRows > 0) {
        return reply.status(422).send({
          error: { code: 'IMPORT_VALIDATION_FAILED', message: 'Some rows are invalid; nothing was imported' },
          preview,
        });
      }
      if (preview.validRows === 0) {
        return reply.status(422).send({
          error: { code: 'NOTHING_TO_IMPORT', message: 'No row is ready to import; nothing was imported' },
          preview,
        });
      }

      const storage = o.storage!;
      const batchId = randomUUID();
      const skipped = preview.totalRows - preview.validRows;
      const keys = importStorageKeys(scope.institutionId, batchId);
      const stored: string[] = [];
      const cleanup = async () => {
        for (const k of stored) await storage.delete(k).catch(() => undefined);
      };
      try {
        await storage.put(keys.csv, up.csv, up.kind === 'xlsx' ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' : 'text/csv');
        stored.push(keys.csv);
        if (up.zip) {
          await storage.put(keys.photos, up.zip, 'application/zip');
          stored.push(keys.photos);
        }
      } catch {
        await cleanup();
        o.log.error({ event: 'import.store_failed', institutionId: scope.institutionId }, 'import source store failed');
        throw new AppError(503, 'STORAGE_UNAVAILABLE', 'File storage is not available');
      }

      try {
        await o.db.withTenant(scope, async (c: PoolClient) => {
          await assertInstitutionActive(c);
          await c.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`igaro.import:${scope.institutionId}`]);
          const active = await c.query<{ n: number }>(
            `SELECT count(*)::int AS n FROM import_batches
              WHERE institution_id = app_institution_id() AND status IN ('PENDING','PROCESSING')
                AND created_at > now() - interval '24 hours'`,
          );
          if (active.rows[0]!.n >= limits.maxActiveBatches) {
            throw new AppError(409, 'TOO_MANY_ACTIVE_IMPORTS', 'Wait for the running imports to finish');
          }
          await c.query(
            `INSERT INTO import_batches (id, institution_id, created_by, filename, source_key, status, total_rows, skipped_rows, columns)
             VALUES ($1, app_institution_id(), $2, $3, $4, 'PENDING', $5, $6, $7::jsonb)`,
            [batchId, scope.userId, up.csvName, keys.csv, preview.totalRows, skipped, JSON.stringify(records[0])],
          );
          // Every row is recorded: ready rows PENDING (the worker issues them), skipped rows SKIPPED with their problem text.
          const rows = data.map((d, i) => {
            const r = results[i]!;
            return {
              n: i + 1,
              s: d === null ? 'SKIPPED' : 'PENDING',
              d: d === null ? {} : (d as ImportRowData),
              e: d === null ? r.errors.map((x) => x.message).join('; ').slice(0, 1000) : null,
              o: records[i + 1],
            };
          });
          await c.query(
            `INSERT INTO import_rows (id, institution_id, batch_id, row_number, status, data, error, original)
             SELECT gen_random_uuid(), app_institution_id(), $1, (e->>'n')::int, (e->>'s')::import_row_status, e->'d', e->>'e', e->'o'
               FROM jsonb_array_elements($2::jsonb) AS e`,
            [batchId, JSON.stringify(rows)],
          );
          await appendAudit(c, {
            institutionId: scope.institutionId,
            actorId: scope.userId,
            action: 'import.created',
            targetType: 'import_batch',
            targetId: batchId,
            metadata: {
              totalRows: preview.totalRows,
              skippedRows: skipped,
              rowsToImport,
              sourceKind: up.kind,
              photosProvided: preview.photos.provided,
              createMissingGroups,
              groupsToCreate: preview.groups.filter((g) => !g.exists).length,
              csvSha256: sha256(up.csv),
              ...(up.zip ? { photosSha256: sha256(up.zip) } : {}),
            },
            ip: o.hashIp?.(req.ip) ?? null,
          });
        });
      } catch (e) {
        await cleanup();
        throw e;
      }

      o.log.info(
        { event: 'import.created', actorId: scope.userId, institutionId: scope.institutionId, batchId, rows: preview.totalRows },
        'import batch created',
      );
      // After commit: ids only. On failure the batch is marked FAILED so it does not wait forever.
      if (o.queue) {
        try {
          await o.queue.enqueue({ institutionId: scope.institutionId, batchId });
        } catch (err) {
          o.log.error(
            { event: 'import.enqueue_failed', institutionId: scope.institutionId, batchId, errorClass: err instanceof Error ? err.name : 'UnknownError' },
            'import job could not be queued',
          );
          await o.db
            .withTenant(scope, (c) =>
              c.query(
                `UPDATE import_batches SET status = 'FAILED', completed_at = now()
                  WHERE id = $1 AND institution_id = app_institution_id() AND status = 'PENDING'`,
                [batchId],
              ),
            )
            .catch(() => undefined);
          throw new AppError(503, 'QUEUE_UNAVAILABLE', 'The import could not be queued; try again');
        }
      }
      return reply.status(202).send({
        batchId,
        status: 'PENDING',
        totalRows: preview.totalRows,
        readyRows: preview.validRows,
        skippedRows: skipped,
        photos: preview.photos,
      });
    });

    // Per-state counts are counted live from the rows, so a page that is reopened (or never left) always shows the truth.
    const COUNTS_SQL = `count(*) FILTER (WHERE r.status = 'PENDING')::int AS pending,
            count(*) FILTER (WHERE r.status = 'IMPORTED')::int AS imported,
            count(*) FILTER (WHERE r.status = 'ERROR')::int AS failed,
            count(*) FILTER (WHERE r.status = 'SKIPPED')::int AS skipped`;

    sub.get<{ Params: { id: string } }>('/credentials/import/:id', ia, async (req, reply) => {
      noStore(reply);
      const scope = tenantScope(req);
      const id = req.params.id;
      if (!isUuid(id)) throw new NotFoundError();
      return o.db.withTenant(scope, async (c) => {
        const b = await c.query<{
          id: string;
          filename: string | null;
          status: string;
          total_rows: number;
          created_at: Date;
          completed_at: Date | null;
          pending: number;
          imported: number;
          failed: number;
          skipped: number;
        }>(
          `SELECT b.id, b.filename, b.status::text AS status, b.total_rows, b.created_at, b.completed_at, ${COUNTS_SQL}
             FROM import_batches b
             LEFT JOIN import_rows r ON r.batch_id = b.id AND r.institution_id = b.institution_id
            WHERE b.id = $1 AND b.institution_id = app_institution_id()
            GROUP BY b.id`,
          [id],
        );
        const row = b.rows[0];
        if (!row) throw new NotFoundError();
        const errs = await c.query<{ row_number: number; error: string | null }>(
          `SELECT row_number, error FROM import_rows
            WHERE batch_id = $1 AND institution_id = app_institution_id() AND status = 'ERROR'
            ORDER BY row_number LIMIT 100`,
          [id],
        );
        return {
          id: row.id,
          filename: row.filename,
          status: row.status,
          totalRows: row.total_rows,
          importedRows: row.imported,
          errorRows: row.failed,
          skippedRows: row.skipped,
          pendingRows: row.pending,
          // One count per row state: they always add up to totalRows. "failed" = the worker could not issue it.
          counts: { pending: row.pending, imported: row.imported, failed: row.failed, skipped: row.skipped },
          problemRows: row.failed + row.skipped,
          createdAt: row.created_at.toISOString(),
          completedAt: row.completed_at ? row.completed_at.toISOString() : null,
          errors: errs.rows.map((r) => ({ row: r.row_number, error: (r.error ?? '').slice(0, 200) })),
        };
      });
    });

    // History of past imports of the institution (newest first), paginated with limit/offset like the holders list.
    sub.get('/credentials/import', ia, async (req, reply) => {
      noStore(reply);
      const scope = tenantScope(req);
      const q = (req.query ?? {}) as Record<string, unknown>;
      if (Object.keys(q).some((k) => k !== 'limit' && k !== 'offset')) throw fileError('UNKNOWN_PROPERTY', 'Unknown query parameter');
      const int = (v: unknown, name: string, def: number, min: number, max: number): number => {
        if (v === undefined) return def;
        if (typeof v !== 'string' || !/^\d{1,9}$/.test(v) || Number(v) < min || Number(v) > max) throw fileError('BAD_REQUEST', `Invalid ${name}`);
        return Number(v);
      };
      const limit = int(q.limit, 'limit', 25, 1, 100);
      const offset = int(q.offset, 'offset', 0, 0, 1_000_000);
      return o.db.withTenant(scope, async (c) => {
        const total = await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM import_batches WHERE institution_id = app_institution_id()`);
        const r = await c.query<{
          id: string;
          filename: string | null;
          status: string;
          total_rows: number;
          created_at: Date;
          completed_at: Date | null;
          created_by_name: string | null;
          pending: number;
          imported: number;
          failed: number;
          skipped: number;
        }>(
          `SELECT b.id, b.filename, b.status::text AS status, b.total_rows, b.created_at, b.completed_at,
                  u.name AS created_by_name, ${COUNTS_SQL}
             FROM (SELECT * FROM import_batches WHERE institution_id = app_institution_id()
                    ORDER BY created_at DESC, id DESC LIMIT $1 OFFSET $2) b
             LEFT JOIN users u ON u.id = b.created_by AND u.institution_id = b.institution_id
             LEFT JOIN import_rows r ON r.batch_id = b.id AND r.institution_id = b.institution_id
            GROUP BY b.id, b.filename, b.status, b.total_rows, b.created_at, b.completed_at, u.name
            ORDER BY b.created_at DESC, b.id DESC`,
          [limit, offset],
        );
        return {
          total: total.rows[0]!.n,
          limit,
          offset,
          items: r.rows.map((b) => ({
            id: b.id,
            filename: b.filename,
            createdBy: b.created_by_name,
            createdAt: b.created_at.toISOString(),
            completedAt: b.completed_at ? b.completed_at.toISOString() : null,
            status: b.status,
            totalRows: b.total_rows,
            issued: b.imported,
            skipped: b.skipped,
            failed: b.failed,
            pending: b.pending,
          })),
        };
      });
    });

    // Rows that were not imported (skipped or failed), with their original columns and a "Problem" column. It writes an
    // audit entry and uses quota, so it is a POST that needs the CSRF header; the old-style GET answers 405 (ADR 0059/0060).
    sub.get<{ Params: { id: string } }>('/credentials/import/:id/problems.csv', ia, async (_req, reply) => {
      noStore(reply);
      void reply.header('Allow', 'POST');
      return reply.status(405).send({
        error: {
          code: 'METHOD_NOT_ALLOWED',
          message: 'Use POST /api/v1/credentials/import/:id/problems.csv',
          use: 'POST /api/v1/credentials/import/:id/problems.csv',
        },
      });
    });

    sub.post<{ Params: { id: string } }>('/credentials/import/:id/problems.csv', ia, async (req, reply) => {
      noStore(reply);
      const scope = tenantScope(req);
      const id = req.params.id;
      if (!isUuid(id)) throw new NotFoundError();
      const wait = await problemsLimiter.consume(scope.institutionId);
      if (wait > 0) throw new RateLimitedError(wait);
      const csv = await o.db.withTenant(scope, async (c) => {
        const b = await c.query<{ columns: unknown }>(
          `SELECT columns FROM import_batches WHERE id = $1 AND institution_id = app_institution_id()`,
          [id],
        );
        if (!b.rows[0]) throw new NotFoundError();
        const rows = await c.query<{ row_number: number; error: string | null; original: unknown }>(
          `SELECT row_number, error, original FROM import_rows
            WHERE batch_id = $1 AND institution_id = app_institution_id() AND status IN ('SKIPPED','ERROR')
              AND data IS DISTINCT FROM '{"erased":true}'::jsonb  -- rows of an erased holder are left out (ADR 0069 D7)
            ORDER BY row_number`,
          [id],
        );
        await appendAudit(c, {
          institutionId: scope.institutionId,
          actorId: scope.userId,
          action: 'import.problems_exported',
          targetType: 'import_batch',
          targetId: id,
          metadata: { rows: rows.rows.length },
          ip: o.hashIp?.(req.ip) ?? null,
        });
        const strs = (v: unknown): string[] => (Array.isArray(v) ? v.map((x) => (typeof x === 'string' ? x : '')) : []);
        const header = strs(b.rows[0].columns);
        const lines = [[...header, 'Problem'].map(csvCell).join(',')];
        for (const r of rows.rows) {
          const cells = strs(r.original);
          while (cells.length < header.length) cells.push('');
          lines.push([...cells, r.error ?? 'The credential could not be issued'].map(csvCell).join(','));
        }
        return `${String.fromCharCode(0xfeff)}${lines.join('\r\n')}\r\n`;
      });
      o.log.info({ event: 'import.problems_exported', actorId: scope.userId, institutionId: scope.institutionId, batchId: id }, 'import problems exported');
      void reply.header('Content-Type', 'text/csv; charset=utf-8');
      void reply.header('Content-Disposition', 'attachment; filename="import-problems.csv"');
      return csv;
    });
  });

  // Templates: built from the type definition only (no tenant data in the file). Code or id of one of the institution's types.
  const templateRoute = (ext: 'csv' | 'xlsx') =>
    app.get<{ Params: { code: string } }>(`/credential-types/:code/import-template.${ext}`, ia, async (req, reply) => {
      noStore(reply);
      const scope = tenantScope(req);
      const code = req.params.code;
      const defs = await o.db.withTenant(scope, async (c) => {
        const t = await c.query<{ attribute_schema: unknown }>(
          `SELECT attribute_schema FROM credential_types
            WHERE institution_id = app_institution_id() AND ${isUuid(code) ? 'id' : 'code'} = $1`,
          [code],
        );
        if (!t.rows[0]) throw new NotFoundError();
        try {
          return parseAttributes(t.rows[0].attribute_schema);
        } catch {
          throw new AppError(409, 'TYPE_SCHEMA_INVALID', 'This credential type has an invalid attribute list');
        }
      });
      if (ext === 'csv') {
        void reply.header('Content-Type', 'text/csv; charset=utf-8');
        void reply.header('Content-Disposition', 'attachment; filename="import-template.csv"');
        return templateCsv(defs);
      }
      void reply.header('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      void reply.header('Content-Disposition', 'attachment; filename="import-template.xlsx"');
      return templateXlsx(defs);
    });
  templateRoute('csv');
  templateRoute('xlsx');
}
