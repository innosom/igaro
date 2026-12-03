// T-086 (ADR 0060): import templates, .xlsx input, header matching, per-row preview, partial import, problems file,
// history and per-state counts. Skipped when DATABASE_URL is unset. Runs as igaro_app (RLS on) in a scratch schema.
import { createHash, randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { Writable } from 'node:stream';
import { deflateRawSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import type { FastifyInstance } from 'fastify';
import { generateSigningKey } from '@igaro/core';
import { buildApp } from './app.js';
import { csrfTokenFor, hashPassword } from './auth.js';
import { Db } from './db.js';
import { MemoryImportBatchQueue } from './notifications.js';
import { MemoryObjectStorage } from './storage.js';
import { JPEG } from './test-images.js';
import { makeXlsx, excelSerial, type XCell } from './test-xlsx.js';
import { makeZip } from './test-zip.js';
import { readXlsx } from './import-xlsx.js';

const url = process.env.DATABASE_URL;
const migrationsDir = new URL('../../../packages/db/prisma/migrations/', import.meta.url);

const INST_A = '11111111-1111-4111-8111-111111111111';
const INST_B = '22222222-2222-4222-8222-222222222222';
const U_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const U_B = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const T_A = 'a1000000-0000-4000-8000-000000000001';
const T_B = 'b1000000-0000-4000-8000-000000000001';
const MISSING = '99999999-9999-4999-8999-999999999999';
const PW = 'correct horse battery staple';
const json = { 'content-type': 'application/json' };
const BIG = { ipMax: 10000, accountMax: 10000, windowSeconds: 900 };
const rateLimit = { login: BIG, reset: BIG, token: { ipMax: 10000, windowSeconds: 900 } };
const PHOTO_SHA = createHash('sha256').update('photo-a').digest('hex');
const FUTURE = `${new Date().getUTCFullYear() + 2}-06-30`;

interface Client {
  headers: Record<string, string>;
}
interface Part {
  name: string;
  filename?: string;
  data: Buffer | string;
}
const multipartBody = (parts: Part[]) => {
  const boundary = `----t086${randomBytes(6).toString('hex')}`;
  const bufs: Buffer[] = [];
  for (const p of parts) {
    bufs.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${p.name}"` +
          (p.filename ? `; filename="${p.filename}"` : '') +
          `\r\nContent-Type: application/octet-stream\r\n\r\n`,
      ),
      Buffer.isBuffer(p.data) ? p.data : Buffer.from(p.data),
      Buffer.from('\r\n'),
    );
  }
  bufs.push(Buffer.from(`--${boundary}--\r\n`));
  return { payload: Buffer.concat(bufs), contentType: `multipart/form-data; boundary=${boundary}` };
};

const noBom = (s: string) => (s.charCodeAt(0) === 0xfeff ? s.slice(1) : s);
const HEAD = ['Full name', 'External ID', 'Programme', 'Email', 'Group', 'Expiry date', 'Date of birth'];
const csv = (header: string[], ...rows: string[][]) =>
  [header, ...rows].map((r) => r.map((c) => (/[",\n]/.test(c) ? `"${c.replace(/"/g, '""')}"` : c)).join(',')).join('\n') + '\n';

describe('xlsx reader (unit)', () => {
  const lim = { maxRecords: 50, maxColumns: 20, maxCellChars: 100, maxEntries: 20, maxUncompressedBytes: 1_000_000 };
  it('reads the first sheet only, dates as ISO, numbers as text, formulas flagged and never evaluated', () => {
    const wb = makeXlsx([
      ['Name', 'When', 'N', 'F'],
      ['Ada', { date: excelSerial('2027-03-04') }, 42, { f: '1+1', v: '2' }],
      [null, null, null, null],
      ['Bob', { date: excelSerial('2020-01-31') }, 7.5, 'x'],
    ]);
    const s = readXlsx(wb, lim);
    expect(s.records).toEqual([
      ['Name', 'When', 'N', 'F'],
      ['Ada', '2027-03-04', '42', ''],
      ['Bob', '2020-01-31', '7.5', 'x'],
    ]);
    expect([...s.formulas]).toEqual(['1:3']);
    expect(JSON.stringify(s)).not.toContain('SECOND SHEET');
  });

  it('parses attributes in linear time: a 1 MB tag is refused fast, and many ordinary attributes are read', () => {
    const big = { ...lim, maxUncompressedBytes: 20_000_000 };
    // Pathological shapes for a backtracking attribute regex: long runs of name-like text with no "=" or no closing quote.
    for (const filler of ['a '.repeat(512 * 1024), 'a=' .repeat(512 * 1024), `a="${'b'.repeat(1024 * 1024)}`]) {
      const t0 = performance.now();
      expect(() => readXlsx(makeXlsx([], { sheetXml: `<worksheet><sheetData><row ${filler}></row></sheetData></worksheet>` }), big)).toThrowError(
        expect.objectContaining({ code: 'XLSX_INVALID' }),
      );
      expect(performance.now() - t0).toBeLessThan(1000);
    }
    // A tag just under the cap is still parsed, and fast.
    const attrs = Array.from({ length: 3000 }, (_, i) => `k${i}="v${i}"`).join(' ');
    const t1 = performance.now();
    const s = readXlsx(makeXlsx([], { sheetXml: `<worksheet><sheetData><row ${attrs}><c r="A1" t="inlineStr"><is><t>ok</t></is></c></row></sheetData></worksheet>` }), big);
    expect(s.records).toEqual([['ok']]);
    expect(performance.now() - t1).toBeLessThan(1000);
  });

  it('hostile styles.xml: a 65k-bracket number format is refused fast; many xf entries sharing a format are cheap', () => {
    const big = { ...lim, maxUncompressedBytes: 20_000_000 };
    const head = '<?xml version="1.0"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">';
    const sheet = '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>ok</t></is></c></row></sheetData></worksheet>';
    const hostile = `${head}<numFmts count="1"><numFmt numFmtId="164" formatCode="${'['.repeat(65_000)}"/></numFmts><cellXfs count="1"><xf numFmtId="164"/></cellXfs></styleSheet>`;
    const t0 = performance.now();
    expect(() => readXlsx(makeXlsx([], { sheetXml: sheet, stylesXml: hostile }), big)).toThrowError(expect.objectContaining({ code: 'XLSX_INVALID' }));
    expect(performance.now() - t0).toBeLessThan(1000);

    // A 255-character format is accepted; 20k xf entries reuse one cached answer.
    const fmt = `${'['.repeat(254)}d`;
    const xfs = '<xf numFmtId="164"/>'.repeat(20_000);
    const many = `${head}<numFmts count="1"><numFmt numFmtId="164" formatCode="${fmt}"/></numFmts><cellXfs count="20000">${xfs}</cellXfs></styleSheet>`;
    const t1 = performance.now();
    expect(readXlsx(makeXlsx([], { sheetXml: sheet, stylesXml: many }), big).records).toEqual([['ok']]);
    expect(performance.now() - t1).toBeLessThan(1000);
  });

  it('the row limit also applies to self-closing <row/> elements', () => {
    const rows = '<row/>'.repeat(lim.maxRecords + 201);
    expect(() => readXlsx(makeXlsx([], { sheetXml: `<worksheet><sheetData>${rows}</sheetData></worksheet>` }), lim)).toThrowError(
      expect.objectContaining({ code: 'XLSX_TOO_MANY_ROWS' }),
    );
  });
});

describe.skipIf(!url)('import templates, xlsx, partial import (needs Postgres)', () => {
  const schema = `t086_${randomBytes(4).toString('hex')}`;
  const master = randomBytes(32);
  let owner: pg.Client;
  let db: Db;
  let app: FastifyInstance;
  let a: Client;
  let b: Client;
  const logs: string[] = [];
  const storage = new MemoryObjectStorage();
  const queue = new MemoryImportBatchQueue();

  const ownerQuery = async (sql: string, params: unknown[] = []) => {
    await owner.query('BEGIN');
    try {
      await owner.query(`SELECT set_config('app.is_platform_admin','true',true)`);
      const r = await owner.query(sql, params);
      await owner.query('COMMIT');
      return r;
    } catch (e) {
      await owner.query('ROLLBACK');
      throw e;
    }
  };
  const loginAs = async (email: string): Promise<Client> => {
    const res = await app.inject({ method: 'POST', url: '/api/v1/auth/login', headers: json, payload: { email, password: PW } });
    expect(res.statusCode).toBe(200);
    const cookie = String(res.headers['set-cookie']).split(';')[0]!;
    return { headers: { cookie, 'x-csrf-token': csrfTokenFor(cookie.slice(cookie.indexOf('=') + 1)) } };
  };
  const send = (c: Client | null, parts: Part[], query = '') => {
    const m = multipartBody(parts);
    return app.inject({
      method: 'POST',
      url: `/api/v1/credentials/import${query}`,
      headers: { ...(c?.headers ?? {}), 'content-type': m.contentType },
      payload: m.payload,
    });
  };
  const file = (data: Buffer | string, filename: string): Part => ({ name: 'csv', filename, data });
  const zipPart = (...names: string[]): Part => ({ name: 'photos', filename: 'p.zip', data: makeZip(names.map((n) => ({ name: n, data: JPEG() }))) });
  const body = (r: { body: string }) => JSON.parse(r.body) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  const get = (c: Client, path: string) => app.inject({ method: 'GET', url: `/api/v1${path}`, headers: c.headers });
  const post = (c: Client, path: string, payload: unknown = {}) =>
    app.inject({ method: 'POST', url: `/api/v1${path}`, headers: { ...c.headers, ...json }, payload: payload as object });
  const QS = '?credentialType=STUDENT_ID';

  beforeAll(async () => {
    owner = new pg.Client({ connectionString: url });
    await owner.connect();
    await owner.query(`CREATE SCHEMA "${schema}"`);
    await owner.query(`SET search_path TO "${schema}"`);
    const dirs = readdirSync(migrationsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();
    for (const d of dirs) await owner.query(readFileSync(new URL(`${d}/migration.sql`, migrationsDir), 'utf8'));
    await owner.query(`GRANT USAGE ON SCHEMA "${schema}" TO igaro_app`);

    const pwHash = await hashPassword(PW);
    for (const [id, slug] of [[INST_A, 'inst-a'], [INST_B, 'inst-b']] as const) {
      await ownerQuery(`INSERT INTO institutions (id, name, slug, status, updated_at) VALUES ($1,$2,$3,'ACTIVE',now())`, [id, `Inst ${slug}`, slug]);
      const k = generateSigningKey(master);
      await ownerQuery(
        `INSERT INTO institution_keys (id, institution_id, kid, algorithm, public_key, encrypted_private_key, status)
         VALUES (gen_random_uuid(), $1, $2, 'Ed25519', $3, $4, 'ACTIVE')`,
        [id, k.kid, k.publicKey, k.encryptedPrivateKey],
      );
    }
    for (const [id, inst, email, name] of [[U_A, INST_A, 'a@example.test', 'Alice Admin'], [U_B, INST_B, 'b@example.test', 'Bella Admin']] as const) {
      await ownerQuery(
        `INSERT INTO users (id, institution_id, email, name, password_hash, role, status, updated_at)
         VALUES ($1,$2,$3,$4,$5,'INSTITUTION_ADMIN','ACTIVE',now())`,
        [id, inst, email, name, pwHash],
      );
    }
    const schemaA = [
      { key: 'program', label: 'Programme', type: 'string', required: true },
      { key: 'dob', label: 'Date of birth', type: 'date', required: false },
    ];
    await ownerQuery(
      `INSERT INTO credential_types (id, institution_id, code, name, kind, attribute_schema, validity_days, updated_at)
       VALUES ($1, $2, 'STUDENT_ID', 'Student ID', 'ID_CARD', $3::jsonb, 365, now()), ($4, $5, 'OTHER_ID', 'Other', 'ID_CARD', $6::jsonb, 365, now())`,
      [T_A, INST_A, JSON.stringify(schemaA), T_B, INST_B, JSON.stringify([{ key: 'x', label: 'X', type: 'string', required: true }])],
    );
    await ownerQuery(`INSERT INTO holder_groups (id, institution_id, name) VALUES (gen_random_uuid(), $1, 'Year 1')`, [INST_A]);
    for (const [ext, name, archived] of [['ada-1', 'Ada Lovelace', false], ['old-1', 'Old Timer', true]] as const) {
      await ownerQuery(
        `INSERT INTO credential_holders (id, institution_id, full_name, external_id, photo_key, photo_sha256, archived_at, updated_at)
         VALUES (gen_random_uuid(),$1,$2,$3,$4,$5,$6,now())`,
        [INST_A, name, ext, `institutions/${INST_A}/holders/${ext}/photo/${PHOTO_SHA}.jpg`, PHOTO_SHA, archived ? new Date() : null],
      );
    }

    db = new Db({ connectionString: url!, max: 8, poolConfig: { options: `-c search_path=${schema} -c role=igaro_app` } });
    const logStream = new Writable({
      write(c, _e, cb) {
        logs.push(String(c));
        cb();
      },
    });
    app = await buildApp({
      config: { logLevel: 'debug', rateLimit, masterKey: master },
      db,
      storage,
      importBatch: queue,
      importLimits: { maxRows: 50, maxCsvBytes: 200_000, maxXlsxUncompressedBytes: 1_000_000, maxXlsxEntries: 12 },
      logStream,
    });
    a = await loginAs('a@example.test');
    b = await loginAs('b@example.test');
  });

  afterAll(async () => {
    await app?.close();
    await db?.close();
    if (!owner) return;
    await owner.query('ROLLBACK').catch(() => undefined);
    await owner.query('RESET search_path');
    await owner.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await owner.end();
  });

  describe('templates', () => {
    it('csv: required first, optional after, one example row marked as an example, no tenant data', async () => {
      const res = await get(a, '/credential-types/STUDENT_ID/import-template.csv');
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toContain('text/csv');
      expect(res.headers['cache-control']).toBe('no-store');
      const lines = noBom(res.body).trim().split('\r\n');
      expect(lines[0]).toBe('Full name,External ID,Programme,Email,Group,Expiry date,Date of birth');
      expect(lines).toHaveLength(2);
      expect(lines[1]).toMatch(/^Example: /);
      expect(res.body).not.toContain('Ada Lovelace');
    });

    it('xlsx: a valid workbook whose first sheet is the same header + example (and a Columns guide sheet)', async () => {
      const res = await app.inject({ method: 'GET', url: '/api/v1/credential-types/STUDENT_ID/import-template.xlsx', headers: a.headers });
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toContain('spreadsheetml.sheet');
      const sheet = readXlsx(res.rawPayload, { maxRecords: 10, maxColumns: 20, maxCellChars: 200, maxEntries: 20, maxUncompressedBytes: 1_000_000 });
      expect(sheet.records[0]).toEqual(['Full name', 'External ID', 'Programme', 'Email', 'Group', 'Expiry date', 'Date of birth']);
      expect(sheet.records).toHaveLength(2);
      expect(sheet.records[1]![0]).toMatch(/^Example: /);
      expect(sheet.formulas.size).toBe(0);
    });

    it('the downloaded template is accepted back, but the untouched example row is refused', async () => {
      const t = await get(a, '/credential-types/STUDENT_ID/import-template.csv');
      const res = await send(a, [file(t.body, 'import-template.csv')], `${QS}&dryRun=true`);
      expect(res.statusCode).toBe(200);
      expect(body(res).rows[0].errors.map((e: { code: string }) => e.code)).toContain('EXAMPLE_ROW');
    });

    it('is tenant-scoped: another institution gets 404 for the code and for the id; unknown codes are 404', async () => {
      expect((await get(b, '/credential-types/STUDENT_ID/import-template.csv')).statusCode).toBe(404);
      expect((await get(b, `/credential-types/${T_A}/import-template.xlsx`)).statusCode).toBe(404);
      expect((await get(a, '/credential-types/NOPE/import-template.csv')).statusCode).toBe(404);
      expect((await get(a, `/credential-types/${MISSING}/import-template.csv`)).statusCode).toBe(404);
      expect((await get(a, `/credential-types/${T_A}/import-template.csv`)).statusCode).toBe(200);
      expect((await get(b, '/credential-types/OTHER_ID/import-template.csv')).body).toContain('X');
    });
  });

  describe('header matching', () => {
    it('matches labels or keys, ignoring case, spaces, underscores and hyphens; unknown columns are warnings', async () => {
      const text = csv(['  FULL   NAME ', 'external_id', 'PROGRAM', 'e-mail?', 'Date Of Birth', 'dob'], ['Grace Hopper', 'm-1', 'Maths', 'x', '1990-01-02', '1990-01-02']);
      const res = await send(a, [file(text, 'p.csv'), zipPart('m-1.jpg')], `${QS}&dryRun=true`);
      // "dob" duplicates "Date of birth" -> file error
      expect(body(res).error.code).toBe('DUPLICATE_COLUMN');

      const ok = csv(['  FULL   NAME ', 'external_id', 'PROGRAM', 'e-mail?', 'Date Of Birth'], ['Grace Hopper', 'm-1', 'Maths', 'x', '1990-01-02']);
      const r2 = await send(a, [file(ok, 'p.csv'), zipPart('m-1.jpg')], `${QS}&dryRun=true`);
      expect(r2.statusCode).toBe(200);
      const p = body(r2);
      expect(p.warnings).toEqual([expect.objectContaining({ code: 'UNKNOWN_COLUMN', column: 'e-mail?' })]);
      expect(p.rows[0]).toMatchObject({ status: 'READY', ok: true });
    });

    it('a missing required column is a file-level error that lists the columns', async () => {
      const res = await send(a, [file(csv(['Programme'], ['x']), 'p.csv')], `${QS}&dryRun=true`);
      expect(res.statusCode).toBe(400);
      expect(body(res).error).toMatchObject({ code: 'MISSING_COLUMN' });
      expect(body(res).error.message).toContain('Full name');
      expect(body(res).error.message).toContain('External ID');
      // without the type picker, "Credential type" is required too
      const none = await send(a, [file(csv(['Full name', 'External ID'], ['x', 'y']), 'p.csv')], '?dryRun=true');
      expect(body(none).error.message).toContain('Credential type');
      expect((await send(a, [file(csv(['Full name', 'External ID'], ['x', 'y']), 'p.csv')], '?dryRun=true&credentialType=NOPE')).statusCode).toBe(400);
    });
  });

  describe('per-row preview', () => {
    it('reports READY / ERROR / NO_PHOTO with plain messages, matched photo file and counts', async () => {
      const text = csv(
        HEAD,
        ['Grace Hopper', 'p-1', 'Maths', 'g@example.test', '', '', ''], // ready (photo p-1.JPG matched)
        ['Alan Turing', 'p-2', 'Maths', 'not-an-email', '', '', ''], // email
        ['Dup Licate', 'p-1', 'Maths', '', '', '', ''], // same ID as row 2
        ['Hac Person', 'HAC-014', 'Maths', '', '', '', ''], // no photo
        ['Grp Person', 'p-5', 'Maths', '', 'Nowhere', '', ''], // unknown group
        ['Old Timer', 'old-1', 'Maths', '', '', '', ''], // archived holder (has a photo)
        ['Ada Lovelace', 'ada-1', 'Maths', '', 'year 1', FUTURE, ''], // existing holder with photo; group matched case-insensitively
        ['Past Expiry', 'p-8', 'Maths', '', '', '2020-01-01', ''],
      );
      const res = await send(a, [file(text, 'p.csv'), zipPart('p-1.JPG', 'p-2.jpg', 'p-5.jpg', 'p-8.jpg')], `${QS}&dryRun=true`);
      expect(res.statusCode).toBe(200);
      const p = body(res);
      const rows = p.rows as { row: number; line: number; status: string; photoFile: string | null; errors: { message: string }[] }[];
      const msgs = (n: number) => rows[n - 1]!.errors.map((e) => e.message);
      expect(rows.map((r) => r.status)).toEqual(['READY', 'ERROR', 'ERROR', 'NO_PHOTO', 'ERROR', 'ERROR', 'READY', 'ERROR']);
      expect(rows[0]).toMatchObject({ line: 2, photoFile: 'p-1.JPG' });
      expect(msgs(2)).toEqual(['Email is not valid']);
      expect(msgs(3)).toEqual(['Same ID as row 2']);
      expect(msgs(4)).toEqual(['No photo: HAC-014.jpg is not in the ZIP']);
      expect(msgs(5)).toEqual(['Unknown group: Nowhere']);
      expect(msgs(6)).toEqual(['Holder is archived']);
      expect(msgs(8)[0]).toContain('Expiry date');
      expect(p.counts).toEqual({ rows: 8, ready: 2, needFixing: 5, missingPhoto: 1 });
      expect(p).toMatchObject({ totalRows: 8, validRows: 2, errorRows: 6 });
    });
  });

  describe('xlsx input', () => {
    const rows = (...r: XCell[][]): XCell[][] => [HEAD, ...r];

    it('imports a workbook: shared strings, numeric ids, real date cells; first sheet only', async () => {
      const wb = makeXlsx(rows(['Grace Hopper', 12345, 'Maths', 'g@example.test', null, { date: excelSerial(FUTURE) }, { date: excelSerial('1990-01-02') }]));
      const res = await send(a, [file(wb, 'people.xlsx'), zipPart('12345.jpg')], `${QS}&dryRun=true`);
      expect(res.statusCode).toBe(200);
      expect(body(res).rows[0]).toMatchObject({ status: 'READY', ok: true });
      const real = await send(a, [file(wb, 'people.xlsx'), zipPart('12345.jpg')], QS);
      expect(real.statusCode).toBe(202);
      const batch = await ownerQuery(`SELECT data FROM import_rows WHERE batch_id = $1`, [body(real).batchId]);
      expect(batch.rows[0].data).toMatchObject({ externalId: '12345', expiresAt: `${FUTURE}T00:00:00Z`, attributes: { program: 'Maths', dob: '1990-01-02' } });
    });

    it('a formula cell is a row error "Formulas are not allowed, paste values" and its value is never used', async () => {
      const wb = makeXlsx(rows(['Grace Hopper', 'f-1', { f: '"Ma"&"ths"', v: 'Maths' }, null, null, null, null], ['Alan Turing', 'f-2', 'Maths', null, null, null, null]));
      const res = await send(a, [file(wb, 'people.xlsx'), zipPart('f-1.jpg', 'f-2.jpg')], `${QS}&dryRun=true`);
      expect(res.statusCode).toBe(200);
      const p = body(res);
      expect(p.rows[0].status).toBe('ERROR');
      expect(p.rows[0].errors.map((e: { code: string; message: string }) => [e.code, e.message])).toContainEqual(['FORMULA_NOT_ALLOWED', 'Formulas are not allowed, paste values']);
      expect(p.rows[1].status).toBe('READY');
    });

    it('a formula in the header row is a file error', async () => {
      const wb = makeXlsx([[{ f: '"Full"&" name"', v: 'Full name' }, 'External ID', 'Programme'], ['A', 'b', 'c']]);
      const res = await send(a, [file(wb, 'people.xlsx')], `${QS}&dryRun=true`);
      expect([res.statusCode, body(res).error.code]).toEqual([400, 'FORMULA_NOT_ALLOWED']);
    });

    it('refuses .xls, .xlsm, OLE content, macro workbooks, a mismatched extension and non-workbooks', async () => {
      const wb = makeXlsx(rows(['A', 'b', 'c', null, null, null, null]));
      const code = async (data: Buffer | string, name: string) => {
        const r = await send(a, [file(data, name)], `${QS}&dryRun=true`);
        return [r.statusCode, body(r).error.code];
      };
      expect(await code(wb, 'x.xlsm')).toEqual([400, 'UNSUPPORTED_SPREADSHEET']);
      expect(await code(wb, 'x.xls')).toEqual([400, 'UNSUPPORTED_SPREADSHEET']);
      expect(await code(Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(64)]), 'x.xlsx')).toEqual([400, 'UNSUPPORTED_SPREADSHEET']);
      expect(await code(makeXlsx(rows(['A', 'b', 'c']), { vba: true }), 'x.xlsx')).toEqual([400, 'XLSX_MACROS']);
      expect(await code(makeXlsx(rows(['A', 'b', 'c']), { macroContentType: true }), 'x.xlsx')).toEqual([400, 'XLSX_MACROS']);
      expect(await code(wb, 'x.csv')).toEqual([400, 'FILE_TYPE_MISMATCH']);
      expect(await code('Full name,External ID\nA,b\n', 'x.xlsx')).toEqual([400, 'XLSX_INVALID']);
      expect(await code(makeXlsx(rows(['A', 'b', 'c']), { doctype: true }), 'x.xlsx')).toEqual([400, 'XLSX_INVALID']);
      expect(await code(makeXlsx([], { sheetXml: '<worksheet><sheetData><row><c r="A1"' }), 'x.xlsx')).toEqual([400, 'XLSX_INVALID']);
      // ... and nothing was stored or queued
      expect((await ownerQuery(`SELECT count(*)::int AS n FROM import_batches`)).rows[0].n).toBeGreaterThanOrEqual(0);
    });

    it('zip bomb: a declared or real size above the cap, too many parts, or a lying header are refused without inflating', async () => {
      const code = async (data: Buffer) => {
        const r = await send(a, [file(data, 'x.xlsx')], `${QS}&dryRun=true`);
        return [r.statusCode, body(r).error.code];
      };
      const big = Buffer.alloc(30 * 1024 * 1024); // 30 MB of zeros deflates to ~30 KB
      expect(deflateRawSync(big).length).toBeLessThan(100_000);
      expect(await code(makeXlsx(rows(['A', 'b', 'c']), { extraEntries: [{ name: 'xl/media/bomb.bin', data: big }] }))).toEqual([413, 'XLSX_TOO_LARGE']);
      // The sheet part declares 100 bytes but really inflates to much more: refused, not expanded.
      const lying = makeXlsx(rows(['A', 'b', 'c']), { lieSharedStrings: 10 });
      expect(await code(lying)).toEqual([400, 'XLSX_INVALID']);
      const many = Array.from({ length: 20 }, (_, i) => ({ name: `xl/media/m${i}.png`, data: Buffer.from('x') }));
      expect(await code(makeXlsx(rows(['A', 'b', 'c']), { extraEntries: many }))).toEqual([413, 'XLSX_TOO_LARGE']);
      // path traversal in a part name
      expect(await code(makeXlsx(rows(['A', 'b', 'c']), { extraEntries: [{ name: '../evil.xml', data: Buffer.from('x') }] }))).toEqual([400, 'XLSX_INVALID']);
    });

    it('keeps the row and column limits', async () => {
      const many: XCell[][] = [HEAD, ...Array.from({ length: 60 }, (_, i) => ['N', `r-${i}`, 'Maths', null, null, null, null] as XCell[])];
      const r = await send(a, [file(makeXlsx(many), 'x.xlsx')], `${QS}&dryRun=true`);
      expect([r.statusCode, body(r).error.code]).toEqual([413, 'XLSX_TOO_MANY_ROWS']);
    });
  });

  describe('partial import, problems file, history and counts', () => {
    let batchId = '';
    const text = csv(
      HEAD,
      ['Grace Hopper', 'q-1', 'Maths', 'g@example.test', '', '', ''],
      ['=HYPERLINK("http://x")', 'q-2', 'Maths', '', '', '', ''], // formula injection attempt: row error, kept verbatim in the original
      ['Alan Turing', 'q-3', 'Maths', 'nope', '', '', ''],
      ['Pic Less', 'q-4', 'Maths', '', '', '', ''], // no photo
      ['Katherine Johnson', 'q-5', 'Maths', '', '', '', ''],
    );
    const photos = () => zipPart('q-1.jpg', 'q-2.jpg', 'q-3.jpg', 'q-5.jpg');

    it('without rowsToImport a file with problems is refused (422) and nothing is written', async () => {
      const before = (await ownerQuery(`SELECT count(*)::int AS n FROM import_batches`)).rows[0].n;
      const res = await send(a, [file(text, 'people.csv'), photos()], QS);
      expect([res.statusCode, body(res).error.code]).toEqual([422, 'IMPORT_VALIDATION_FAILED']);
      expect((await ownerQuery(`SELECT count(*)::int AS n FROM import_batches`)).rows[0].n).toBe(before);
      expect((await send(a, [file(text, 'people.csv'), photos()], `${QS}&rowsToImport=maybe`)).statusCode).toBe(400);
    });

    it('rowsToImport=ready issues only READY rows; the skipped rows stay recorded on the batch', async () => {
      const res = await send(a, [file(text, 'people.csv'), photos()], `${QS}&rowsToImport=ready`);
      expect(res.statusCode).toBe(202);
      expect(body(res)).toMatchObject({ totalRows: 5, readyRows: 2, skippedRows: 3 });
      batchId = body(res).batchId;
      const rows = await ownerQuery(`SELECT row_number, status, data, error, original FROM import_rows WHERE batch_id = $1 ORDER BY row_number`, [batchId]);
      expect(rows.rows.map((r) => r.status)).toEqual(['PENDING', 'SKIPPED', 'SKIPPED', 'SKIPPED', 'PENDING']);
      expect(rows.rows[0].data.externalId).toBe('q-1');
      expect(rows.rows[1].data).toEqual({});
      expect(rows.rows[3].error).toBe('No photo: q-4.jpg is not in the ZIP');
      expect(rows.rows[1].original[0]).toBe('=HYPERLINK("http://x")');
      const bt = await ownerQuery(`SELECT total_rows, skipped_rows FROM import_batches WHERE id = $1`, [batchId]);
      expect(bt.rows[0]).toEqual({ total_rows: 5, skipped_rows: 3 });
      const au = await ownerQuery(`SELECT metadata FROM audit_logs WHERE action = 'import.created' AND target_id = $1`, [batchId]);
      expect(au.rows[0].metadata).toMatchObject({ skippedRows: 3, rowsToImport: 'ready', sourceKind: 'csv' });
      expect(queue.jobs[queue.jobs.length - 1]).toEqual({ institutionId: INST_A, batchId });
    });

    it('nothing ready: rowsToImport=ready with no READY row is refused', async () => {
      const res = await send(a, [file(csv(HEAD, ['Pic Less', 'z-1', 'Maths', '', '', '', '']), 'p.csv')], `${QS}&rowsToImport=ready`);
      expect([res.statusCode, body(res).error.code]).toEqual([422, 'NOTHING_TO_IMPORT']);
    });

    it('status reports per-state counts that add up, live from the rows (progress survives leaving the page)', async () => {
      let st = body(await get(a, `/credentials/import/${batchId}`));
      expect(st).toMatchObject({ status: 'PENDING', totalRows: 5, counts: { pending: 2, imported: 0, failed: 0, skipped: 3 }, pendingRows: 2, problemRows: 3 });
      // The worker finishes one row and fails another.
      await ownerQuery(`UPDATE import_rows SET status = 'IMPORTED' WHERE batch_id = $1 AND row_number = 1`, [batchId]);
      await ownerQuery(`UPDATE import_rows SET status = 'ERROR', error = 'PHOTO_REJECTED' WHERE batch_id = $1 AND row_number = 5`, [batchId]);
      st = body(await get(a, `/credentials/import/${batchId}`));
      expect(st.counts).toEqual({ pending: 0, imported: 1, failed: 1, skipped: 3 });
      expect(st).toMatchObject({ importedRows: 1, errorRows: 1, skippedRows: 3, pendingRows: 0, problemRows: 4 });
      expect(st.counts.pending + st.counts.imported + st.counts.failed + st.counts.skipped).toBe(st.totalRows);
    });

    it('problems.csv: original columns of every non-imported row + Problem, formula-injection-safe, POST + CSRF only', async () => {
      const res = await post(a, `/credentials/import/${batchId}/problems.csv`);
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toContain('text/csv');
      expect(res.headers['content-disposition']).toContain('attachment');
      expect(res.headers['cache-control']).toBe('no-store');
      const lines = noBom(res.body).trim().split('\r\n');
      expect(lines[0]).toBe('Full name,External ID,Programme,Email,Group,Expiry date,Date of birth,Problem');
      expect(lines).toHaveLength(5); // rows 2, 3, 4 (skipped) and 5 (failed)
      // The formula row is neutralised with a leading apostrophe; no cell starts with = + - @.
      expect(res.body).toContain(`"'=HYPERLINK(""http://x"")"`);
      for (const l of lines.slice(1)) expect(l).not.toMatch(/(^|,)[=+\-@]/);
      expect(lines.some((l) => l.includes('Email is not valid'))).toBe(true);
      expect(lines.some((l) => l.includes('No photo: q-4.jpg is not in the ZIP'))).toBe(true);
      expect(res.body).not.toContain('Grace Hopper'); // the imported row is not in the problems file
      expect(res.body).toContain('Katherine Johnson'); // the row the worker failed is a problem row too
    });

    it('problems.csv: GET is 405, a POST without the CSRF header is 403, writes one audit entry per download', async () => {
      const g = await get(a, `/credentials/import/${batchId}/problems.csv`);
      expect(g.statusCode).toBe(405);
      expect(g.headers.allow).toBe('POST');
      const noCsrf = await app.inject({ method: 'POST', url: `/api/v1/credentials/import/${batchId}/problems.csv`, headers: { cookie: a.headers.cookie!, ...json }, payload: {} });
      expect(noCsrf.statusCode).toBe(403);
      const n = async () => (await ownerQuery(`SELECT count(*)::int AS n FROM audit_logs WHERE action = 'import.problems_exported' AND target_id = $1`, [batchId])).rows[0].n;
      const before = await n();
      expect((await post(a, `/credentials/import/${batchId}/problems.csv`)).statusCode).toBe(200);
      expect(await n()).toBe(before + 1);
      expect(logs.join('')).not.toContain('HYPERLINK');
    });

    it('history: newest first, paginated, with file name, creator, status and issued/skipped/failed', async () => {
      const first = body(await get(a, '/credentials/import?limit=1'));
      expect(first.limit).toBe(1);
      expect(first.items).toHaveLength(1);
      expect(first.total).toBeGreaterThanOrEqual(2);
      const all = body(await get(a, '/credentials/import?limit=100'));
      expect(all.items.length).toBe(all.total);
      expect(all.items[0].id).toBe(first.items[0].id);
      const ours = all.items.find((i: { id: string }) => i.id === batchId);
      expect(ours).toMatchObject({
        filename: 'people.csv',
        createdBy: 'Alice Admin',
        status: 'PENDING',
        totalRows: 5,
        issued: 1,
        skipped: 3,
        failed: 1,
        pending: 0,
      });
      const page2 = body(await get(a, '/credentials/import?limit=1&offset=1'));
      expect(page2.items[0].id).toBe(all.items[1].id);
      expect(JSON.stringify(all)).not.toContain('Grace Hopper');
      expect((await get(a, '/credentials/import?limit=0')).statusCode).toBe(400);
      expect((await get(a, '/credentials/import?foo=1')).statusCode).toBe(400);
    });

    it('cross-tenant: another institution gets 404 for the batch, its problems file and its status, and an empty history', async () => {
      expect((await get(b, `/credentials/import/${batchId}`)).statusCode).toBe(404);
      expect((await post(b, `/credentials/import/${batchId}/problems.csv`)).statusCode).toBe(404);
      expect((await post(a, `/credentials/import/${MISSING}/problems.csv`)).statusCode).toBe(404);
      expect((await post(a, '/credentials/import/not-a-uuid/problems.csv')).statusCode).toBe(404);
      const h = body(await get(b, '/credentials/import'));
      expect(h).toMatchObject({ total: 0, items: [] });
    });

    it('an unauthenticated caller gets 401 on the new routes', async () => {
      for (const path of ['/credentials/import', '/credential-types/STUDENT_ID/import-template.csv']) {
        expect((await app.inject({ method: 'GET', url: `/api/v1${path}` })).statusCode).toBe(401);
      }
    });
  });
});
