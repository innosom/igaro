// Integration tests for the branding studio API (T-075, ADR 0052; acceptance B1-B6, B8, B11 (API part), B13, B14, B16-B18,
// B23-B26). Skipped when DATABASE_URL is unset. Runs as the restricted igaro_app role in a scratch schema, so RLS is real.
import { createHash, randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { Writable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import type { FastifyInstance } from 'fastify';
import { canonicalize, generateSigningKey } from '@igaro/core';
import { BUILT_INS, cloneTemplate, type Template } from '@igaro/card-design';
import { buildApp } from './app.js';
import { csrfTokenFor, hashPassword } from './auth.js';
import { Db } from './db.js';
import {
  MemoryCardPreviewQueue,
  MemoryCardRenderQueue,
  MemoryCardRerenderQueue,
  MemoryDesignAssetQueue,
} from './notifications.js';
import { MemoryObjectStorage } from './storage.js';
import { JPEG, PNG, pngChunk } from './test-images.js';

const url = process.env.DATABASE_URL;
const migrationsDir = new URL('../../../packages/db/prisma/migrations/', import.meta.url);

const INST_A = '11111111-1111-4111-8111-111111111111';
const INST_B = '22222222-2222-4222-8222-222222222222';
const U_PA = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const U_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const U_B = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const TYPE_A = 'a1000000-0000-4000-8000-000000000001'; // ID_CARD with attribute "program"
const TYPE_A_CERT = 'a1000000-0000-4000-8000-000000000002'; // CERTIFICATE
const TYPE_B = 'b1000000-0000-4000-8000-000000000001';
const BG_A = 'a2000000-0000-4000-8000-000000000001'; // READY BACKGROUND CR80_LANDSCAPE, white
const LOGO_A = 'a2000000-0000-4000-8000-000000000002'; // READY LOGO
const LOGODARK_A = 'a2000000-0000-4000-8000-000000000003'; // READY LOGO_DARK
const PROC_A = 'a2000000-0000-4000-8000-000000000004'; // PROCESSING LOGO
const BG_A_DARK = 'a2000000-0000-4000-8000-000000000005'; // READY BACKGROUND with a dark grid
const BG_B = 'b2000000-0000-4000-8000-000000000001';
const LOGO_B = 'b2000000-0000-4000-8000-000000000002';
const H_A = 'a0000000-0000-4000-8000-000000000001';
const MISSING = '99999999-9999-4999-8999-999999999999';
const PW = 'correct horse battery staple';
const PHOTO_SHA = createHash('sha256').update('photo-a').digest('hex');
const json = { 'content-type': 'application/json' };
const BIG = { ipMax: 10000, accountMax: 10000, windowSeconds: 900 };
const rateLimit = { login: BIG, reset: BIG, token: { ipMax: 10000, windowSeconds: 900 } };
const HOUR = 3600;

interface Client {
  headers: Record<string, string>;
}

const multipartBody = (parts: { name: string; filename?: string; data: Buffer | string }[]) => {
  const boundary = `----t075${randomBytes(6).toString('hex')}`;
  const bufs: Buffer[] = [];
  for (const p of parts) {
    bufs.push(
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${p.name}"${p.filename ? `; filename="${p.filename}"` : ''}\r\n\r\n`),
      Buffer.from(p.data),
      Buffer.from('\r\n'),
    );
  }
  bufs.push(Buffer.from(`--${boundary}--\r\n`));
  return { payload: Buffer.concat(bufs), contentType: `multipart/form-data; boundary=${boundary}` };
};

const pngWithSize = (w: number, h: number): Buffer => {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', Buffer.alloc(6, 7)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
};
const WEBP = (() => {
  const b = Buffer.alloc(30);
  b.write('RIFF', 0, 'latin1');
  b.writeUInt32LE(22, 4);
  b.write('WEBPVP8X', 8, 'latin1');
  b.writeUInt32LE(10, 16);
  b.writeUIntLE(99, 24, 3); // width 100
  b.writeUIntLE(49, 27, 3); // height 50
  return b;
})();
const SVG = Buffer.from('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="5" height="5"/></svg>');
const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');
const GIF = Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;', 'latin1');
const DOCX = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(40, 1)]);

const tpl = (id: string): Template => cloneTemplate(BUILT_INS.find((b) => b.id === id)!.template);

describe.skipIf(!url)('branding studio API (needs Postgres)', () => {
  const schema = `t075_${randomBytes(4).toString('hex')}`;
  const master = randomBytes(32);
  let owner: pg.Client;
  let db: Db;
  let app: FastifyInstance;
  let small: FastifyInstance; // tight rate limits
  let pa: Client;
  let a: Client;
  let b: Client;
  const storage = new MemoryObjectStorage();
  const rerender = new MemoryCardRerenderQueue();
  const assetQueue = new MemoryDesignAssetQueue();
  const previewQueue = new MemoryCardPreviewQueue();
  const cardRender = new MemoryCardRenderQueue();
  const logs: string[] = [];

  const ownerQuery = async (sql: string, params: unknown[] = []) => {
    await owner.query('BEGIN');
    await owner.query(`SELECT set_config('app.is_platform_admin','true',true)`);
    try {
      const r = await owner.query(sql, params);
      await owner.query('COMMIT');
      return r;
    } catch (e) {
      await owner.query('ROLLBACK');
      throw e;
    }
  };
  const loginAs = async (target: FastifyInstance, email: string): Promise<Client> => {
    const res = await target.inject({ method: 'POST', url: '/api/v1/auth/login', headers: json, payload: { email, password: PW } });
    expect(res.statusCode).toBe(200);
    const cookie = String(res.headers['set-cookie']).split(';')[0]!;
    return { headers: { cookie, 'x-csrf-token': csrfTokenFor(cookie.slice(cookie.indexOf('=') + 1)) } };
  };
  const call = (c: Client | null, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, payload?: unknown, target = app) =>
    target.inject({
      method,
      url: `/api/v1/institution${path}`,
      headers: { ...(c?.headers ?? {}), ...(payload === undefined ? {} : json) },
      ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
    });
  const upload = (c: Client | null, query: string, parts: Parameters<typeof multipartBody>[0], target = app) => {
    const m = multipartBody(parts);
    return target.inject({
      method: 'POST',
      url: `/api/v1/institution/design-assets${query}`,
      headers: { ...(c?.headers ?? {}), 'content-type': m.contentType },
      payload: m.payload,
    });
  };
  const audits = async (action: string) =>
    (await ownerQuery(`SELECT target_id, metadata FROM audit_logs WHERE action = $1 AND institution_id = $2 ORDER BY seq`, [action, INST_A]))
      .rows as { target_id: string; metadata: Record<string, unknown> }[];
  const auditCount = async (inst = INST_A) =>
    ((await ownerQuery(`SELECT count(*)::int AS n FROM audit_logs WHERE institution_id = $1`, [inst])).rows[0] as { n: number }).n;
  const resetDesigns = async () => {
    await owner.query('BEGIN');
    await owner.query(`SELECT set_config('app.is_platform_admin','true',true)`);
    await owner.query('ALTER TABLE card_designs DISABLE TRIGGER card_designs_guard_trg');
    await owner.query('DELETE FROM card_designs');
    await owner.query('ALTER TABLE card_designs ENABLE TRIGGER card_designs_guard_trg');
    await owner.query('DELETE FROM card_design_previews');
    await owner.query('COMMIT');
    rerender.jobs.length = 0;
  };
  const resetTheme = async () => {
    await ownerQuery(
      `UPDATE institutions SET primary_color = '#1d4ed8', secondary_color = '#0f172a', accent_color = '#1d4ed8', text_color = '#0f172a',
         background_color = '#ffffff', heading_font = 'noto-sans', body_font = 'noto-sans', logo_key = NULL, logo_dark_key = NULL, status = 'ACTIVE'`,
    );
    rerender.jobs.length = 0;
  };

  const createDraft = async (c: Client, body: Record<string, unknown>) => {
    const r = await call(c, 'POST', '/card-designs', body);
    expect(r.statusCode, r.body).toBe(201);
    return r.json() as { id: string; revision: number; version: number; template: Template; templateSha256: string; warnings: { code: string }[]; status: string };
  };
  const publish = (c: Client, id: string, rev: number) => call(c, 'POST', `/card-designs/${id}/publish`, { expectedRevision: rev });
  const errCode = (r: { json: () => unknown }) => (r.json() as { error: { code: string } }).error.code;
  const detailCodes = (r: { json: () => unknown }) => ((r.json() as { error: { details: { code: string }[] } }).error.details ?? []).map((d) => d.code);

  beforeAll(async () => {
    owner = new pg.Client({ connectionString: url });
    await owner.connect();
    await owner.query(`CREATE SCHEMA "${schema}"`);
    await owner.query(`SET search_path TO "${schema}"`);
    const dirs = readdirSync(migrationsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
    for (const d of dirs) await owner.query(readFileSync(new URL(`${d}/migration.sql`, migrationsDir), 'utf8'));
    await owner.query(`GRANT USAGE ON SCHEMA "${schema}" TO igaro_app`);

    const pwHash = await hashPassword(PW);
    for (const [id, slug] of [[INST_A, 'inst-a'], [INST_B, 'inst-b']] as const) {
      await ownerQuery(`INSERT INTO institutions (id, name, slug, updated_at) VALUES ($1,$2,$3,now())`, [id, `Inst ${slug}`, slug]);
      const k = generateSigningKey(master);
      await ownerQuery(
        `INSERT INTO institution_keys (id, institution_id, kid, algorithm, public_key, encrypted_private_key, status)
         VALUES (gen_random_uuid(), $1, $2, 'Ed25519', $3, $4, 'ACTIVE')`,
        [id, k.kid, k.publicKey, k.encryptedPrivateKey],
      );
    }
    for (const [id, inst, code, kind] of [
      [TYPE_A, INST_A, 'STUDENT_ID', 'ID_CARD'],
      [TYPE_A_CERT, INST_A, 'DIPLOMA', 'CERTIFICATE'],
      [TYPE_B, INST_B, 'STUDENT_ID', 'ID_CARD'],
    ] as const) {
      await ownerQuery(
        `INSERT INTO credential_types (id, institution_id, code, name, kind, attribute_schema, validity_days, updated_at)
         VALUES ($1, $2, $3, $3, $4::credential_kind, $5::jsonb, 365, now())`,
        [id, inst, code, kind, JSON.stringify([{ key: 'program', label: 'Programme', type: 'string', required: true }])],
      );
    }
    for (const [id, inst, email, role] of [
      [U_PA, null, 'pa@example.test', 'PLATFORM_ADMIN'],
      [U_A, INST_A, 'a@example.test', 'INSTITUTION_ADMIN'],
      [U_B, INST_B, 'b@example.test', 'INSTITUTION_ADMIN'],
    ] as const) {
      await ownerQuery(
        `INSERT INTO users (id, institution_id, email, name, password_hash, role, status, updated_at) VALUES ($1,$2,$3,'Name',$4,$5,'ACTIVE',now())`,
        [id, inst, email, pwHash, role],
      );
    }
    const cells = 86 * 54;
    const grid = (min: number, max: number) => JSON.stringify({ cellMm: 1, cols: 86, rows: 54, min: Array<number>(cells).fill(min), max: Array<number>(cells).fill(max) });
    const sha = (n: string) => createHash('sha256').update(n).digest('hex');
    const assets: [string, string, string, string | null, string, string | null, string | null][] = [
      [BG_A, INST_A, 'BACKGROUND', 'CR80_LANDSCAPE', 'READY', `institutions/${INST_A}/design-assets/${BG_A}.png`, grid(10000, 10000)],
      [LOGO_A, INST_A, 'LOGO', null, 'READY', `institutions/${INST_A}/logo/${LOGO_A}.png`, null],
      [LOGODARK_A, INST_A, 'LOGO_DARK', null, 'READY', `institutions/${INST_A}/logo-dark/${LOGODARK_A}.png`, null],
      [PROC_A, INST_A, 'LOGO', null, 'PROCESSING', null, null],
      [BG_A_DARK, INST_A, 'BACKGROUND', 'CR80_LANDSCAPE', 'READY', `institutions/${INST_A}/design-assets/${BG_A_DARK}.png`, grid(0, 500)],
      [BG_B, INST_B, 'BACKGROUND', 'CR80_LANDSCAPE', 'READY', `institutions/${INST_B}/design-assets/${BG_B}.png`, grid(10000, 10000)],
      [LOGO_B, INST_B, 'LOGO', null, 'READY', `institutions/${INST_B}/logo/${LOGO_B}.png`, null],
    ];
    for (const [id, inst, purpose, canvas, status, key, g] of assets) {
      await ownerQuery(
        `INSERT INTO design_assets (id, institution_id, purpose, canvas, source_type, status, output_key, sha256, luminance_grid)
         VALUES ($1,$2,$3::design_asset_purpose,$4::design_canvas,'PNG',$5::design_asset_status,$6,$7,$8::jsonb)`,
        [id, inst, purpose, canvas, status, key, key ? sha(id) : null, g],
      );
    }
    await ownerQuery(
      `INSERT INTO credential_holders (id, institution_id, full_name, external_id, photo_key, photo_sha256, updated_at) VALUES ($1,$2,'Ada','ext-1',$3,$4,now())`,
      [H_A, INST_A, `institutions/${INST_A}/holders/${H_A}/photo/p.png`, PHOTO_SHA],
    );

    db = new Db({ connectionString: url!, max: 8, poolConfig: { options: `-c search_path=${schema} -c role=igaro_app` } });
    const logStream = new Writable({
      write(c, _e, cb) {
        logs.push(String(c));
        cb();
      },
    });
    const big = { max: 100000, windowSeconds: HOUR };
    app = await buildApp({
      config: { logLevel: 'debug', rateLimit, masterKey: master },
      db,
      storage,
      cardRerender: rerender,
      designAssetQueue: assetQueue,
      cardPreviewQueue: previewQueue,
      cardRender,
      brandingRateLimit: { writes: big, uploads: big, previews: big },
      designAssetMaxBytes: 4096,
      logStream,
    });
    small = await buildApp({
      config: { logLevel: 'error', rateLimit },
      db,
      storage,
      cardRerender: rerender,
      designAssetQueue: assetQueue,
      cardPreviewQueue: previewQueue,
      brandingRateLimit: { writes: { max: 2, windowSeconds: HOUR }, uploads: { max: 1, windowSeconds: HOUR }, previews: { max: 2, windowSeconds: HOUR } },
    });
    pa = await loginAs(app, 'pa@example.test');
    a = await loginAs(app, 'a@example.test');
    b = await loginAs(app, 'b@example.test');
  });

  afterAll(async () => {
    await app?.close();
    await small?.close();
    await db?.close();
    if (!owner) return;
    await owner.query('ROLLBACK').catch(() => undefined);
    await owner.query('RESET search_path');
    await owner.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await owner.end();
  });

  // ---------------------------------------------------------------------------------------------------------------
  describe('authorization (B24)', () => {
    const routes: ['GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', string, unknown?][] = [
      ['GET', '/theme'],
      ['PATCH', '/theme', { accentColor: '#112233' }],
      ['GET', '/design-assets'],
      ['GET', `/design-assets/${BG_A}`],
      ['DELETE', `/design-assets/${BG_A}`],
      ['GET', '/card-designs/built-ins'],
      ['GET', '/card-designs'],
      ['GET', '/card-designs/effective?kind=ID_CARD'],
      ['GET', `/card-designs/${MISSING}`],
      ['POST', '/card-designs', { kind: 'ID_CARD', from: { builtIn: 'id-classic' } }],
      ['PUT', `/card-designs/${MISSING}`, { template: {}, expectedRevision: 1 }],
      ['DELETE', `/card-designs/${MISSING}`],
      ['POST', `/card-designs/${MISSING}/publish`, { expectedRevision: 1 }],
      ['POST', '/card-designs/revert', { kind: 'ID_CARD' }],
      ['POST', '/card-designs/preview', { kind: 'ID_CARD', template: {} }],
      ['GET', `/card-designs/previews/${MISSING}`],
    ];
    it('401 without a session and 403 for a platform admin on every branding route', async () => {
      const before = await auditCount();
      for (const [m, p, body] of routes) {
        expect((await call(null, m, p, body)).statusCode, `${m} ${p} anon`).toBe(401);
        expect((await call(pa, m, p, body)).statusCode, `${m} ${p} platform`).toBe(403);
      }
      const up = await upload(pa, '?purpose=LOGO', [{ name: 'file', filename: 'l.png', data: PNG() }]);
      expect(up.statusCode).toBe(403);
      expect((await upload(null, '?purpose=LOGO', [{ name: 'file', filename: 'l.png', data: PNG() }])).statusCode).toBe(401);
      expect(await auditCount()).toBe(before);
    });
    it('mutations need the CSRF header', async () => {
      const noCsrf: Client = { headers: { cookie: a.headers.cookie! } };
      expect((await call(noCsrf, 'PATCH', '/theme', { accentColor: '#112233' })).statusCode).toBe(403);
      expect((await call(noCsrf, 'POST', '/card-designs', { kind: 'ID_CARD', from: { builtIn: 'id-classic' } })).statusCode).toBe(403);
      expect((await upload(noCsrf, '?purpose=LOGO', [{ name: 'file', filename: 'l.png', data: PNG() }])).statusCode).toBe(403);
    });
  });

  // ---------------------------------------------------------------------------------------------------------------
  describe('theme (B1-B6)', () => {
    it('GET returns the defaults without storage keys; responses are no-store', async () => {
      await resetTheme();
      const r = await call(a, 'GET', '/theme');
      expect(r.statusCode).toBe(200);
      expect(r.headers['cache-control']).toBe('no-store');
      expect(r.json()).toMatchObject({
        primaryColor: '#1d4ed8', secondaryColor: '#0f172a', accentColor: '#1d4ed8', textColor: '#0f172a', backgroundColor: '#ffffff',
        headingFont: 'noto-sans', bodyFont: 'noto-sans', hasLogo: false, hasLogoDark: false, logoAssetId: null, logoDarkAssetId: null, warnings: [],
      });
      expect(r.body).not.toMatch(/institutions\//);
    });

    it('B1: PATCH five colours and two fonts: lower-cased, one audit entry, re-render queued', async () => {
      await resetTheme();
      const n = (await audits('theme.updated')).length;
      const r = await call(a, 'PATCH', '/theme', {
        primaryColor: '#AA0000', secondaryColor: '#00AA00', accentColor: '#0000AA', textColor: '#111111', backgroundColor: '#FFFFFF',
        headingFont: 'playfair-display', bodyFont: 'inter',
      });
      expect(r.statusCode, r.body).toBe(200);
      expect(r.json()).toMatchObject({ primaryColor: '#aa0000', secondaryColor: '#00aa00', accentColor: '#0000aa', textColor: '#111111', backgroundColor: '#ffffff', headingFont: 'playfair-display', bodyFont: 'inter' });
      expect((await call(a, 'GET', '/theme')).json()).toMatchObject({ primaryColor: '#aa0000', bodyFont: 'inter' });
      const entries = await audits('theme.updated');
      expect(entries).toHaveLength(n + 1);
      expect(entries[n]!.metadata.fields).toEqual(expect.arrayContaining(['primaryColor', 'headingFont']));
      expect(JSON.stringify(entries[n]!.metadata)).not.toMatch(/institutions\//);
      expect(rerender.jobs).toEqual([{ institutionId: INST_A, kind: null, credentialTypeId: null }]);
      // the legacy profile endpoint sees the same colours
      expect((await call(a, 'GET', '')).json()).toMatchObject({ primaryColor: '#aa0000', secondaryColor: '#00aa00' });
      await resetTheme();
    });

    it('a PATCH that changes nothing writes no audit entry and queues nothing', async () => {
      await resetTheme();
      const n = await auditCount();
      const r = await call(a, 'PATCH', '/theme', { accentColor: '#1d4ed8' });
      expect(r.statusCode).toBe(200);
      expect(await auditCount()).toBe(n);
      expect(rerender.jobs).toHaveLength(0);
    });

    it('B2: 4.48:1 text is 400 LOW_CONTRAST and changes nothing; 4.54:1 succeeds', async () => {
      await resetTheme();
      const n = await auditCount();
      const bad = await call(a, 'PATCH', '/theme', { textColor: '#777777', backgroundColor: '#ffffff' });
      expect(bad.statusCode).toBe(400);
      expect(errCode(bad)).toBe('LOW_CONTRAST');
      expect((await call(a, 'GET', '/theme')).json()).toMatchObject({ textColor: '#0f172a' });
      expect(await auditCount()).toBe(n);
      const ok = await call(a, 'PATCH', '/theme', { textColor: '#767676', backgroundColor: '#ffffff' });
      expect(ok.statusCode).toBe(200);
      // a dark background makes the old dark text fail even though only the background changed
      const dark = await call(a, 'PATCH', '/theme', { backgroundColor: '#777777' });
      expect(errCode(dark)).toBe('LOW_CONTRAST');
      await resetTheme();
    });

    it('B4: unknown font, bad colours, unknown and empty bodies', async () => {
      const codes = async (body: unknown) => {
        const r = await call(a, 'PATCH', '/theme', body);
        expect(r.statusCode, JSON.stringify(body)).toBe(400);
        return errCode(r);
      };
      expect(await codes({ headingFont: 'comic-sans' })).toBe('UNKNOWN_FONT');
      expect(await codes({ bodyFont: 5 })).toBe('UNKNOWN_FONT');
      expect(await codes({ primaryColor: 'red' })).toBe('INVALID_COLOR');
      expect(await codes({ accentColor: '#FFF' })).toBe('INVALID_COLOR');
      expect(await codes({ textColor: '#fff;background:url(x)' })).toBe('INVALID_COLOR');
      expect(await codes({ institutionId: INST_B })).toBe('UNKNOWN_PROPERTY');
      expect(await codes({})).toBe('BAD_REQUEST');
    });

    it('warns (not blocks) about low non-text contrast of brand colours', async () => {
      await resetTheme();
      const r = await call(a, 'PATCH', '/theme', { accentColor: '#eeeeee' });
      expect(r.statusCode).toBe(200);
      const w = (r.json() as { warnings: { code: string; fields: string[]; ratio: number }[] }).warnings;
      expect(w).toEqual([{ code: 'LOW_NON_TEXT_CONTRAST', fields: ['accentColor', 'backgroundColor'], ratio: expect.any(Number) }]);
      await resetTheme();
    });

    it('logos: READY assets of the right purpose set logo_key; clear with null; foreign, unknown and not-ready are refused', async () => {
      await resetTheme();
      expect((await call(a, 'PATCH', '/theme', { logoAssetId: LOGO_B })).statusCode).toBe(404); // foreign
      expect((await call(a, 'PATCH', '/theme', { logoAssetId: MISSING })).statusCode).toBe(404);
      expect((await call(a, 'PATCH', '/theme', { logoAssetId: 'not-a-uuid' })).statusCode).toBe(404);
      expect(errCode(await call(a, 'PATCH', '/theme', { logoAssetId: PROC_A }))).toBe('ASSET_NOT_READY');
      expect(errCode(await call(a, 'PATCH', '/theme', { logoAssetId: LOGODARK_A }))).toBe('ASSET_PURPOSE_MISMATCH');
      expect(errCode(await call(a, 'PATCH', '/theme', { logoDarkAssetId: LOGO_A }))).toBe('ASSET_PURPOSE_MISMATCH');
      expect(errCode(await call(a, 'PATCH', '/theme', { logoAssetId: BG_A }))).toBe('ASSET_PURPOSE_MISMATCH');

      const ok = await call(a, 'PATCH', '/theme', { logoAssetId: LOGO_A, logoDarkAssetId: LOGODARK_A });
      expect(ok.statusCode, ok.body).toBe(200);
      expect(ok.json()).toMatchObject({ hasLogo: true, hasLogoDark: true, logoAssetId: LOGO_A, logoDarkAssetId: LOGODARK_A });
      const stored = (await ownerQuery(`SELECT logo_key, logo_dark_key FROM institutions WHERE id = $1`, [INST_A])).rows[0];
      expect(stored).toEqual({ logo_key: `institutions/${INST_A}/logo/${LOGO_A}.png`, logo_dark_key: `institutions/${INST_A}/logo-dark/${LOGODARK_A}.png` });
      expect(ok.body).not.toMatch(/institutions\//);
      // in use: the asset cannot be deleted while the theme uses it
      expect(errCode(await call(a, 'DELETE', `/design-assets/${LOGO_A}`))).toBe('ASSET_IN_USE');
      const cleared = await call(a, 'PATCH', '/theme', { logoAssetId: null, logoDarkAssetId: null });
      expect(cleared.json()).toMatchObject({ hasLogo: false, logoAssetId: null, logoDarkAssetId: null });
      expect((await audits('theme.updated')).at(-1)!.metadata.values).toEqual({ logoAssetId: null, logoDarkAssetId: null });
    });

    it('B5: a theme change that would break a published design is 409 THEME_BREAKS_DESIGN with design and element ids', async () => {
      await resetTheme();
      await resetDesigns();
      const t = tpl('id-classic');
      (t.front.elements.find((e) => e.id === 'holder-name') as { color: string }).color = 'theme.primary';
      const d = await createDraft(a, { kind: 'ID_CARD', from: { template: t } });
      expect((await publish(a, d.id, d.revision)).statusCode).toBe(200);
      const n = await auditCount();

      const r = await call(a, 'PATCH', '/theme', { primaryColor: '#cccccc' });
      expect(r.statusCode).toBe(409);
      expect(errCode(r)).toBe('THEME_BREAKS_DESIGN');
      const details = (r.json() as { error: { details: { designId: string; elementId?: string; code: string }[] } }).error.details;
      expect(details).toEqual(expect.arrayContaining([expect.objectContaining({ designId: d.id, elementId: 'holder-name', code: 'LOW_CONTRAST' })]));
      expect((await call(a, 'GET', '/theme')).json()).toMatchObject({ primaryColor: '#1d4ed8' }); // unchanged
      expect(await auditCount()).toBe(n);
      // the legacy PATCH /institution is held to the same rule
      const legacy = await call(a, 'PATCH', '', { primaryColor: '#cccccc' });
      expect(legacy.statusCode).toBe(409);
      expect(errCode(legacy)).toBe('THEME_BREAKS_DESIGN');
      // a font change is fine, and a safe colour change too
      expect((await call(a, 'PATCH', '/theme', { headingFont: 'lato' })).statusCode).toBe(200);
      expect((await call(a, 'PATCH', '', { primaryColor: '#000080' })).statusCode).toBe(200);
      await resetTheme();
      await resetDesigns();
    });

    it('B5b: theme.primary used as the QR colour: primary #ffffff is 409 QR_LOW_CONTRAST on both PATCH routes', async () => {
      await resetTheme();
      await resetDesigns();
      const t = tpl('id-classic');
      (t.front.elements.find((e) => e.type === 'qr') as { color: string }).color = 'theme.primary';
      const d = await createDraft(a, { kind: 'ID_CARD', from: { template: t } });
      expect((await publish(a, d.id, d.revision)).statusCode).toBe(200);
      const n = await auditCount();

      for (const [path, body] of [
        ['/theme', { primaryColor: '#ffffff' }],
        ['', { primaryColor: '#ffffff' }],
      ] as const) {
        const r = await call(a, 'PATCH', path, body);
        expect(r.statusCode, path).toBe(409);
        expect(errCode(r)).toBe('THEME_BREAKS_DESIGN');
        const details = (r.json() as { error: { details: { designId: string; elementId?: string; code: string }[] } }).error.details;
        expect(details).toEqual(expect.arrayContaining([expect.objectContaining({ designId: d.id, elementId: 'qr', code: 'QR_LOW_CONTRAST' })]));
      }
      expect((await call(a, 'GET', '/theme')).json()).toMatchObject({ primaryColor: '#1d4ed8' }); // unchanged
      expect(await auditCount()).toBe(n);
      expect((await call(a, 'PATCH', '/theme', { primaryColor: '#000080' })).statusCode).toBe(200);
      await resetTheme();
      await resetDesigns();
    });

    it('PATCH /institution queues a re-render for colour and card title changes', async () => {
      await resetTheme();
      expect((await call(a, 'PATCH', '', { cardTitle: 'Campus card' })).statusCode).toBe(200);
      expect(rerender.jobs).toHaveLength(1);
      expect((await call(a, 'PATCH', '', { publicFields: ['photo'] })).statusCode).toBe(200);
      expect(rerender.jobs).toHaveLength(1); // not a visual change
    });

    it('a suspended institution cannot change its theme (409)', async () => {
      await resetTheme();
      await ownerQuery(`UPDATE institutions SET status = 'SUSPENDED' WHERE id = $1`, [INST_A]);
      expect(errCode(await call(a, 'PATCH', '/theme', { accentColor: '#112233' }))).toBe('INSTITUTION_SUSPENDED');
      expect((await call(a, 'GET', '/theme')).statusCode).toBe(200);
      await resetTheme();
    });

    it('429 with Retry-After over the writes limit', async () => {
      await ownerQuery('DELETE FROM rate_limit_counters');
      const s = await loginAs(small, 'a@example.test');
      expect((await call(s, 'PATCH', '/theme', { accentColor: '#112233' }, small)).statusCode).toBe(200);
      expect((await call(s, 'PATCH', '/theme', { accentColor: '#112244' }, small)).statusCode).toBe(200);
      const r = await call(s, 'PATCH', '/theme', { accentColor: '#112255' }, small);
      expect(r.statusCode).toBe(429);
      expect(Number(r.headers['retry-after'])).toBeGreaterThan(0);
      await resetTheme();
      await ownerQuery('DELETE FROM rate_limit_counters');
    });
  });

  // ---------------------------------------------------------------------------------------------------------------
  describe('designs', () => {
    it('lists the six built-ins, each valid', async () => {
      const r = await call(a, 'GET', '/card-designs/built-ins');
      const items = (r.json() as { items: { id: string; kind: string; canvas: string; template: Template }[] }).items;
      expect(items.map((i) => i.id)).toEqual(['id-classic', 'id-band', 'id-portrait', 'cert-classic', 'cert-modern', 'cert-portrait']);
      expect(items.filter((i) => i.kind === 'ID_CARD').every((i) => i.canvas.startsWith('CR80'))).toBe(true);
    });

    it('creates a draft from every built-in, audits it, and the draft publishes cleanly', async () => {
      await resetDesigns();
      const seen: Record<string, number> = {};
      for (const bi of BUILT_INS) {
        seen[bi.kind] = (seen[bi.kind] ?? 0) + 1;
        const n = (await audits('card_design.created')).length;
        const d = await createDraft(a, { kind: bi.kind, from: { builtIn: bi.id } });
        expect(d).toMatchObject({ status: 'DRAFT', version: seen[bi.kind], revision: 1, warnings: [] });
        expect((await audits('card_design.created'))[n]!.metadata).toMatchObject({ designId: d.id, kind: bi.kind, credentialTypeId: null, version: seen[bi.kind], from: `builtIn:${bi.id}` });
        const p = await publish(a, d.id, d.revision);
        expect(p.statusCode, `${bi.id}: ${p.body}`).toBe(200);
        // next iteration of the same kind starts a new version in the same slot
        await call(a, 'POST', '/card-designs/revert', { kind: bi.kind });
      }
    });

    it('B13: invalid templates are 400 INVALID_TEMPLATE with matching codes', async () => {
      await resetDesigns();
      const post = async (t: unknown) => {
        const r = await call(a, 'POST', '/card-designs', { kind: 'ID_CARD', from: { template: t } });
        expect(r.statusCode, JSON.stringify(t).slice(0, 80)).toBe(400);
        expect(errCode(r)).toBe('INVALID_TEMPLATE');
        return detailCodes(r);
      };
      const noQr = tpl('id-classic');
      noQr.front.elements = noQr.front.elements.filter((e) => e.type !== 'qr');
      expect(await post(noQr)).toContain('QR_COUNT');
      const two = tpl('id-classic');
      two.front.elements.push({ ...two.front.elements.find((e) => e.type === 'qr')!, id: 'qr-2' });
      expect(await post(two)).toContain('QR_COUNT');
      const backQr = tpl('id-classic');
      const q = backQr.front.elements.find((e) => e.type === 'qr')!;
      backQr.front.elements = backQr.front.elements.filter((e) => e !== q);
      backQr.back = { backgroundColor: 'theme.background', backgroundAssetId: null, elements: [q] };
      expect(await post(backQr)).toContain('QR_ON_BACK');
      const out = tpl('id-classic');
      out.front.elements[0]!.width = 200;
      expect(await post(out)).toContain('OUT_OF_BOUNDS');
      const extra = { ...tpl('id-classic'), evil: 1 };
      expect(await post(extra)).toContain('UNKNOWN_PROPERTY');
      const url = tpl('cert-classic');
      expect((await call(a, 'POST', '/card-designs', { kind: 'CERTIFICATE', from: { template: { ...url, front: { ...url.front, elements: url.front.elements.map((e) => (e.type === 'text' ? { ...e, content: 'visit evil.example' } : e)) } } } })).statusCode).toBe(400);
      const css = tpl('id-classic');
      (css.front.elements.find((e) => e.type === 'rect') as { fill: string }).fill = '#fff;background:url(x)';
      expect(await post(css)).toContain('INVALID_COLOR');
      const kindMismatch = await call(a, 'POST', '/card-designs', { kind: 'CERTIFICATE', from: { template: tpl('id-classic') } });
      expect(detailCodes(kindMismatch)).toContain('CANVAS_KIND_MISMATCH');
      // non-finite numbers and prototype keys arrive as JSON text
      for (const raw of ['{"kind":"ID_CARD","from":{"template":{"__proto__":{"x":1}}}}', '{"kind":"ID_CARD","from":{"template":{"schema":"igaro.card-design.v1","canvas":"CR80_LANDSCAPE","front":{"backgroundColor":"#ffffff","backgroundAssetId":null,"elements":[{"x":1e400}]},"back":null}}}']) {
        const r = await app.inject({ method: 'POST', url: '/api/v1/institution/card-designs', headers: { ...a.headers, ...json }, payload: raw });
        expect(r.statusCode, raw).toBe(400);
      }
      const nan = await app.inject({ method: 'POST', url: '/api/v1/institution/card-designs', headers: { ...a.headers, ...json }, payload: '{"kind":"ID_CARD","from":{"template":{"x":NaN}}}' });
      expect(nan.statusCode).toBe(400);
      expect(await auditCount()).toBeGreaterThan(0);
      expect((await ownerQuery('SELECT count(*)::int AS n FROM card_designs')).rows[0]).toEqual({ n: 0 });
    });

    it('B14: save with warnings, publish 409 naming each failure; passing values publish', async () => {
      await resetDesigns();
      const cases: [string, (t: Template) => void, string][] = [
        ['QR 19.9 mm', (t) => { const q = t.front.elements.find((e) => e.type === 'qr')!; q.width = 19.9; q.height = 19.9; }, 'QR_TOO_SMALL'],
        ['overlap 0.1 mm', (t) => { const e = t.front.elements.find((x) => x.id === 'verify-notice')!; e.x = 60; e.y = 31; e.width = 3.7; e.height = 4; }, 'QR_OVERLAP'],
        ['0.5 mm from the edge', (t) => { t.front.elements.find((e) => e.type === 'qr')!.x = 65.1; }, 'QR_TOO_CLOSE_TO_EDGE'],
        ['grey QR', (t) => { (t.front.elements.find((e) => e.type === 'qr') as { color: string }).color = '#aaaaaa'; }, 'QR_LOW_CONTRAST'],
        ['5.5 pt name', (t) => { (t.front.elements.find((e) => e.type === 'holderName') as { size: number }).size = 5.5; }, 'FONT_TOO_SMALL'],
        ['low contrast text', (t) => { (t.front.elements.find((e) => e.type === 'holderName') as { color: string }).color = '#777777'; }, 'LOW_CONTRAST'],
        ['no photo', (t) => { t.front.elements = t.front.elements.filter((e) => e.type !== 'photo'); }, 'REQUIRED_ELEMENT_MISSING'],
      ];
      for (const [label, mutate, code] of cases) {
        const t = tpl('id-classic');
        mutate(t);
        const d = await createDraft(a, { kind: 'ID_CARD', from: { template: t } });
        expect(d.warnings.map((w) => w.code), label).toContain(code);
        const p = await publish(a, d.id, d.revision);
        expect(p.statusCode, label).toBe(409);
        expect(errCode(p)).toBe('DESIGN_NOT_PUBLISHABLE');
        expect(detailCodes(p), label).toContain(code);
        expect((await call(a, 'DELETE', `/card-designs/${d.id}`)).statusCode).toBe(204);
      }
      // boundary values publish: 20 mm, touching edges, black, 6 pt
      const t = tpl('id-classic');
      const q = t.front.elements.find((e) => e.type === 'qr')!;
      q.width = 20; q.height = 20;
      const n = t.front.elements.find((x) => x.id === 'verify-notice')!;
      n.x = 60; n.y = 31; n.width = 3.6; n.height = 4; // touches the QR at x = 63.6
      (t.front.elements.find((e) => e.type === 'holderName') as { size: number }).size = 6;
      const d = await createDraft(a, { kind: 'ID_CARD', from: { template: t } });
      expect(d.warnings).toEqual([]);
      expect((await publish(a, d.id, d.revision)).statusCode).toBe(200);
      await resetDesigns();
    });

    it('a background image: the luminance grid decides text contrast (worst case)', async () => {
      await resetDesigns();
      const light = tpl('id-classic');
      light.front.backgroundAssetId = BG_A;
      // text sits on the white header? no: header rect carries it; the holder name sits on the white image
      const d1 = await createDraft(a, { kind: 'ID_CARD', from: { template: light } });
      expect(d1.warnings).toEqual([]);
      const dark = tpl('id-classic');
      dark.front.backgroundAssetId = BG_A_DARK;
      const d2 = await call(a, 'PUT', `/card-designs/${d1.id}`, { template: dark, expectedRevision: d1.revision });
      expect(d2.statusCode).toBe(200);
      const w = (d2.json() as { warnings: { code: string; elementId: string }[] }).warnings;
      expect(w.some((x) => x.code === 'LOW_CONTRAST' && x.elementId === 'holder-name')).toBe(true);
      expect(errCode(await publish(a, d1.id, 2))).toBe('DESIGN_NOT_PUBLISHABLE');
      await resetDesigns();
    });

    it('slot rules: DRAFT_EXISTS, KIND_MISMATCH, type slots, unknown attributes', async () => {
      await resetDesigns();
      const d = await createDraft(a, { kind: 'ID_CARD', from: { builtIn: 'id-classic' } });
      const dup = await call(a, 'POST', '/card-designs', { kind: 'ID_CARD', from: { builtIn: 'id-band' } });
      expect(dup.statusCode).toBe(409);
      expect(dup.json()).toMatchObject({ error: { code: 'DRAFT_EXISTS', draftId: d.id } });
      expect(errCode(await call(a, 'POST', '/card-designs', { kind: 'ID_CARD', from: { builtIn: 'cert-classic' } }))).toBe('KIND_MISMATCH');
      expect(errCode(await call(a, 'POST', '/card-designs', { kind: 'ID_CARD', credentialTypeId: TYPE_A_CERT, from: { builtIn: 'id-classic' } }))).toBe('KIND_MISMATCH');
      expect(errCode(await call(a, 'POST', '/card-designs', { kind: 'ID_CARD', from: { builtIn: 'nope' } }))).toBe('UNKNOWN_BUILT_IN');
      expect(errCode(await call(a, 'POST', '/card-designs', { kind: 'ID_CARD', from: { builtIn: 'id-classic', designId: d.id } }))).toBe('BAD_REQUEST');
      expect(errCode(await call(a, 'POST', '/card-designs', { kind: 'X', from: { builtIn: 'id-classic' } }))).toBe('INVALID_KIND');

      // a type-scoped slot is separate and validates attribute keys against that type
      const typed = await createDraft(a, { kind: 'ID_CARD', credentialTypeId: TYPE_A, from: { builtIn: 'id-classic' } });
      expect(typed.version).toBe(1);
      const t = tpl('id-classic');
      t.front.elements.push({ id: 'attr', type: 'attribute', x: 4, y: 41, width: 20, height: 4, key: 'faculty', showLabel: true, font: 'body', size: 7, weight: 400, color: 'theme.text', align: 'left', verticalAlign: 'middle', uppercase: false, fill: null, maxLines: 1 });
      const bad = await call(a, 'PUT', `/card-designs/${typed.id}`, { template: t, expectedRevision: 1 });
      expect(detailCodes(bad)).toContain('UNKNOWN_ATTRIBUTE');
      (t.front.elements.find((e) => e.id === 'attr') as { key: string }).key = 'program';
      expect((await call(a, 'PUT', `/card-designs/${typed.id}`, { template: t, expectedRevision: 1 })).statusCode).toBe(200);
      await resetDesigns();
    });

    it('update: revision conflict, audit with hash, DESIGN_NOT_DRAFT; discard is audited', async () => {
      await resetDesigns();
      const d = await createDraft(a, { kind: 'ID_CARD', from: { builtIn: 'id-classic' } });
      const t = tpl('id-classic');
      t.front.backgroundColor = '#f0f0f0';
      const n = (await audits('card_design.updated')).length;
      const u = await call(a, 'PUT', `/card-designs/${d.id}`, { template: t, expectedRevision: 1 });
      expect(u.statusCode, u.body).toBe(200);
      expect(u.json()).toMatchObject({ revision: 2, status: 'DRAFT' });
      const sha = createHash('sha256').update(canonicalize(t), 'utf8').digest('hex');
      expect((u.json() as { templateSha256: string }).templateSha256).toBe(sha);
      expect((await audits('card_design.updated'))[n]!.metadata).toEqual({ designId: d.id, revision: 2, templateSha256: sha });
      const stale = await call(a, 'PUT', `/card-designs/${d.id}`, { template: t, expectedRevision: 1 });
      expect(stale.statusCode).toBe(409);
      expect(errCode(stale)).toBe('REVISION_CONFLICT');
      expect(errCode(await publish(a, d.id, 1))).toBe('REVISION_CONFLICT');
      expect(errCode(await call(a, 'PUT', `/card-designs/${d.id}`, { template: t, expectedRevision: 'x' }))).toBe('INVALID_REVISION');

      const p = await publish(a, d.id, 2);
      expect(p.statusCode).toBe(200);
      expect(errCode(await call(a, 'PUT', `/card-designs/${d.id}`, { template: t, expectedRevision: 2 }))).toBe('DESIGN_NOT_DRAFT');
      expect(errCode(await call(a, 'DELETE', `/card-designs/${d.id}`))).toBe('DESIGN_NOT_DRAFT');
      expect(errCode(await publish(a, d.id, 2))).toBe('DESIGN_NOT_DRAFT');

      const d2 = await createDraft(a, { kind: 'ID_CARD', from: { designId: d.id } });
      expect(d2.version).toBe(2);
      expect(d2.templateSha256).toBe(sha); // copied from the published version
      expect((await call(a, 'DELETE', `/card-designs/${d2.id}`)).statusCode).toBe(204);
      expect((await audits('card_design.discarded')).at(-1)!.target_id).toBe(d2.id);
      expect((await call(a, 'GET', `/card-designs/${d2.id}`)).statusCode).toBe(404);
      await resetDesigns();
    });

    it('B16: publish keeps exactly one PUBLISHED row, archives the previous, audits the template hash, queues one re-render', async () => {
      await resetDesigns();
      const t1 = tpl('id-classic');
      const d1 = await createDraft(a, { kind: 'ID_CARD', from: { template: t1 } });
      const p1 = await publish(a, d1.id, d1.revision);
      expect(p1.statusCode).toBe(200);
      expect(p1.json()).toMatchObject({ archivedDesignId: null, rerenderQueued: true, design: { status: 'PUBLISHED', version: 1 } });
      expect(rerender.jobs).toEqual([{ institutionId: INST_A, kind: 'ID_CARD', credentialTypeId: null }]);

      const t2 = tpl('id-band');
      const d2 = await createDraft(a, { kind: 'ID_CARD', from: { template: t2 } });
      expect(d2.version).toBe(2);
      const p2 = await publish(a, d2.id, d2.revision);
      expect(p2.json()).toMatchObject({ archivedDesignId: d1.id, rerenderQueued: true });
      const rows = (await ownerQuery(`SELECT id, status FROM card_designs ORDER BY version`)).rows;
      expect(rows).toEqual([{ id: d1.id, status: 'ARCHIVED' }, { id: d2.id, status: 'PUBLISHED' }]);

      const pub = (await audits('card_design.published')).at(-1)!;
      expect(pub.metadata).toEqual({ designId: d2.id, version: 2, templateSha256: createHash('sha256').update(canonicalize(t2), 'utf8').digest('hex'), archivedDesignId: d1.id });

      // the store has the same hash and the immutability trigger holds at API level (B18)
      const stored = (await ownerQuery(`SELECT template_sha256 FROM card_designs WHERE id = $1`, [d2.id])).rows[0] as { template_sha256: string };
      expect(stored.template_sha256).toBe(pub.metadata.templateSha256);
      await expect(db.withTenant({ kind: 'tenant', userId: U_A, institutionId: INST_A }, (c) => c.query(`UPDATE card_designs SET template = '{}'::jsonb WHERE id = $1`, [d2.id]))).rejects.toMatchObject({ code: '23514' });
      await expect(db.withTenant({ kind: 'tenant', userId: U_A, institutionId: INST_A }, (c) => c.query(`DELETE FROM card_designs WHERE id = $1`, [d2.id]))).rejects.toMatchObject({ code: '23001' });
      await expect(db.withTenant({ kind: 'tenant', userId: U_A, institutionId: INST_A }, (c) => c.query(`UPDATE card_designs SET template = '{}'::jsonb WHERE id = $1`, [d1.id]))).rejects.toMatchObject({ code: '23514' });

      // a queue failure is logged and never fails the publish
      rerender.fail = true;
      const d3 = await createDraft(a, { kind: 'ID_CARD', from: { builtIn: 'id-portrait' } });
      const p3 = await publish(a, d3.id, d3.revision);
      rerender.fail = false;
      expect(p3.statusCode).toBe(200);
      expect(p3.json()).toMatchObject({ rerenderQueued: false });
      await resetDesigns();
    });

    it('a suspended institution cannot publish or revert (409)', async () => {
      await resetDesigns();
      const d = await createDraft(a, { kind: 'ID_CARD', from: { builtIn: 'id-classic' } });
      await ownerQuery(`UPDATE institutions SET status = 'SUSPENDED' WHERE id = $1`, [INST_A]);
      expect(errCode(await publish(a, d.id, 1))).toBe('INSTITUTION_SUSPENDED');
      expect(errCode(await call(a, 'POST', '/card-designs/revert', { kind: 'ID_CARD' }))).toBe('INSTITUTION_SUSPENDED');
      await resetTheme();
      await resetDesigns();
    });

    it('B17: revert falls back type -> kind -> built-in, is idempotent, and audits only real changes', async () => {
      await resetDesigns();
      const eff = async (typeId?: string) => (await call(a, 'GET', `/card-designs/effective?kind=ID_CARD${typeId ? `&credentialTypeId=${typeId}` : ''}`)).json() as { source: string; builtInId?: string; design?: { id: string }; template: Template };
      expect(await eff()).toMatchObject({ source: 'BUILT_IN', builtInId: 'id-classic' });
      expect((await call(a, 'GET', '/card-designs/effective?kind=CERTIFICATE')).json()).toMatchObject({ source: 'BUILT_IN', builtInId: 'cert-classic' });

      const kindDesign = await createDraft(a, { kind: 'ID_CARD', from: { builtIn: 'id-band' } });
      await publish(a, kindDesign.id, 1);
      const typeDesign = await createDraft(a, { kind: 'ID_CARD', credentialTypeId: TYPE_A, from: { builtIn: 'id-portrait' } });
      await publish(a, typeDesign.id, 1);
      expect(await eff()).toMatchObject({ source: 'KIND', design: { id: kindDesign.id } });
      expect(await eff(TYPE_A)).toMatchObject({ source: 'TYPE', design: { id: typeDesign.id } });
      expect((await call(a, 'GET', `/card-designs/effective?kind=ID_CARD&credentialTypeId=${TYPE_B}`)).statusCode).toBe(404);
      expect(errCode(await call(a, 'GET', `/card-designs/effective?kind=ID_CARD&credentialTypeId=${TYPE_A_CERT}`))).toBe('KIND_MISMATCH');

      rerender.jobs.length = 0;
      const n = (await audits('card_design.reverted')).length;
      const r1 = await call(a, 'POST', '/card-designs/revert', { kind: 'ID_CARD', credentialTypeId: TYPE_A });
      expect(r1.json()).toEqual({ reverted: true, archivedDesignId: typeDesign.id, rerenderQueued: true });
      expect(rerender.jobs).toEqual([{ institutionId: INST_A, kind: 'ID_CARD', credentialTypeId: TYPE_A }]);
      expect(await eff(TYPE_A)).toMatchObject({ source: 'KIND' });
      const r2 = await call(a, 'POST', '/card-designs/revert', { kind: 'ID_CARD', credentialTypeId: TYPE_A });
      expect(r2.json()).toEqual({ reverted: false, archivedDesignId: null, rerenderQueued: false });
      expect((await audits('card_design.reverted'))).toHaveLength(n + 1);
      await call(a, 'POST', '/card-designs/revert', { kind: 'ID_CARD' });
      expect(await eff()).toMatchObject({ source: 'BUILT_IN' });
      expect(rerender.jobs).toHaveLength(2);

      // an old version can be copied into a new draft and published again
      const again = await createDraft(a, { kind: 'ID_CARD', from: { designId: kindDesign.id } });
      expect(again.version).toBe(2);
      expect((await publish(a, again.id, 1)).statusCode).toBe(200);
      await resetDesigns();
    });

    it('lists with filters and pages newest first; list items carry no template', async () => {
      await resetDesigns();
      const ids: string[] = [];
      for (const id of ['id-classic', 'id-band', 'id-portrait']) {
        const d = await createDraft(a, { kind: 'ID_CARD', from: { builtIn: id } });
        ids.push(d.id);
        await publish(a, d.id, 1);
      }
      const page1 = (await call(a, 'GET', '/card-designs?kind=ID_CARD&limit=2')).json() as { items: { id: string; template?: unknown; status: string }[]; nextCursor: string | null };
      expect(page1.items.map((i) => i.id)).toEqual([ids[2], ids[1]]);
      expect(page1.items.every((i) => i.template === undefined)).toBe(true);
      expect(page1.nextCursor).toBeTruthy();
      const page2 = (await call(a, 'GET', `/card-designs?kind=ID_CARD&limit=2&cursor=${page1.nextCursor}`)).json() as { items: { id: string }[]; nextCursor: string | null };
      expect(page2.items.map((i) => i.id)).toEqual([ids[0]]);
      expect(page2.nextCursor).toBeNull();
      expect(((await call(a, 'GET', '/card-designs?status=PUBLISHED')).json() as { items: unknown[] }).items).toHaveLength(1);
      expect(((await call(a, 'GET', '/card-designs?kind=CERTIFICATE')).json() as { items: unknown[] }).items).toHaveLength(0);
      for (const q of ['?kind=X', '?status=Y', '?limit=0', '?cursor=zz', '?x=1', '?credentialTypeId=nope']) expect((await call(a, 'GET', `/card-designs${q}`)).statusCode, q).toBe(400);
      await resetDesigns();
    });
  });

  // ---------------------------------------------------------------------------------------------------------------
  describe('previews', () => {
    it('stores the validated template, answers 202 with an id and queues a job with ids only', async () => {
      await resetDesigns();
      previewQueue.jobs.length = 0;
      const r = await call(a, 'POST', '/card-designs/preview', { kind: 'ID_CARD', template: tpl('id-classic') });
      expect(r.statusCode, r.body).toBe(202);
      const { previewId } = r.json() as { previewId: string };
      expect(previewQueue.jobs).toEqual([{ institutionId: INST_A, previewId }]);
      expect(JSON.stringify(previewQueue.jobs)).not.toMatch(/template|front/);
      const st = await call(a, 'GET', `/card-designs/previews/${previewId}`);
      expect(st.json()).toEqual({ status: 'PENDING', warnings: [] });

      await ownerQuery(`UPDATE card_design_previews SET status = 'READY' WHERE id = $1`, [previewId]);
      const ready = (await call(a, 'GET', `/card-designs/previews/${previewId}`)).json() as { status: string; front: string; back?: string };
      expect(ready.status).toBe('READY');
      expect(ready.front).toContain(encodeURIComponent(`institutions/${INST_A}/design-previews/${previewId}.png`));
      expect(ready.front).toContain('expires=60');
      expect(ready.back).toBeUndefined(); // no back side

      await ownerQuery(`UPDATE card_design_previews SET expires_at = now() - interval '1 second' WHERE id = $1`, [previewId]);
      expect((await call(a, 'GET', `/card-designs/previews/${previewId}`)).statusCode).toBe(404);
      expect(await audits('card_design.previewed')).toHaveLength(0); // previews are not audited
      await resetDesigns();
    });

    it('an invalid template creates nothing; at most 3 pending; a queue failure marks it FAILED (503)', async () => {
      await resetDesigns();
      const bad = tpl('id-classic');
      bad.front.elements = bad.front.elements.filter((e) => e.type !== 'qr');
      expect((await call(a, 'POST', '/card-designs/preview', { kind: 'ID_CARD', template: bad })).statusCode).toBe(400);
      expect((await ownerQuery('SELECT count(*)::int AS n FROM card_design_previews')).rows[0]).toEqual({ n: 0 });

      for (let i = 0; i < 3; i++) expect((await call(a, 'POST', '/card-designs/preview', { kind: 'ID_CARD', template: tpl('id-classic') })).statusCode).toBe(202);
      const over = await call(a, 'POST', '/card-designs/preview', { kind: 'ID_CARD', template: tpl('id-classic') });
      expect(over.statusCode).toBe(429);
      expect(over.headers['retry-after']).toBeDefined();
      await ownerQuery(`UPDATE card_design_previews SET status = 'READY'`);

      previewQueue.fail = true;
      const down = await call(a, 'POST', '/card-designs/preview', { kind: 'ID_CARD', template: tpl('id-classic') });
      previewQueue.fail = false;
      expect(down.statusCode).toBe(503);
      expect(errCode(down)).toBe('QUEUE_UNAVAILABLE');
      expect((await ownerQuery(`SELECT count(*)::int AS n FROM card_design_previews WHERE status = 'FAILED'`)).rows[0]).toEqual({ n: 1 });
      await resetDesigns();
    });

    it('429 over the previews hourly limit', async () => {
      await ownerQuery('DELETE FROM rate_limit_counters');
      const s = await loginAs(small, 'a@example.test');
      for (let i = 0; i < 2; i++) {
        const ok = await call(s, 'POST', '/card-designs/preview', { kind: 'ID_CARD', template: tpl('id-classic') }, small);
        expect(ok.statusCode).toBe(202);
        await ownerQuery(`UPDATE card_design_previews SET status = 'READY'`);
      }
      expect((await call(s, 'POST', '/card-designs/preview', { kind: 'ID_CARD', template: tpl('id-classic') }, small)).statusCode).toBe(429);
      await resetDesigns();
      await ownerQuery('DELETE FROM rate_limit_counters');
    });
  });

  // ---------------------------------------------------------------------------------------------------------------
  describe('design assets (stage 1 of ADR 0052 (d))', () => {
    const keysOf = () => [...storage.objects.keys()].filter((k) => k.includes('/design-assets/') && k.endsWith('/source'));
    const clearUploads = async () => {
      await ownerQuery(`DELETE FROM design_assets WHERE id NOT IN ($1,$2,$3,$4,$5,$6,$7)`, [BG_A, LOGO_A, LOGODARK_A, PROC_A, BG_A_DARK, BG_B, LOGO_B]);
      for (const k of keysOf()) storage.objects.delete(k);
      assetQueue.jobs.length = 0;
    };

    it('B7 (API part): accepts PNG, JPEG, WebP, SVG and (background only) PDF as 202 PROCESSING without leaking keys', async () => {
      await clearUploads();
      // PROC_A counts as one pending upload: park it so five more fit under the quota
      await ownerQuery(`UPDATE design_assets SET status = 'REJECTED', rejection_code = 'IMAGE_INVALID' WHERE id = $1`, [PROC_A]);
      const cases: [string, string, Buffer, string][] = [
        ['LOGO', 'logo.png', PNG(), 'PNG'],
        ['LOGO_DARK', 'logo.jpg', JPEG(), 'JPEG'],
        ['LOGO', 'logo.webp', WEBP, 'WEBP'],
        ['LOGO', 'logo.svg', SVG, 'SVG'],
      ];
      const created: string[] = [];
      for (const [purpose, filename, data, type] of cases) {
        const r = await upload(a, `?purpose=${purpose}`, [{ name: 'file', filename: `secret-${filename}`, data }]);
        expect(r.statusCode, `${type}: ${r.body}`).toBe(202);
        const v = r.json() as { id: string; status: string; sourceType: string; canvas: unknown; originalFilename: string };
        expect(v).toMatchObject({ status: 'PROCESSING', sourceType: type, canvas: null, originalFilename: `secret-${filename}` });
        expect(r.body).not.toMatch(/institutions\/|design-assets|\/source/);
        created.push(v.id);
        expect(storage.objects.has(`institutions/${INST_A}/design-assets/${v.id}/source`)).toBe(true);
        expect(storage.objects.get(`institutions/${INST_A}/design-assets/${v.id}/source`)!.contentType).toBe('application/octet-stream');
      }
      const pdf = await upload(a, '?purpose=BACKGROUND&canvas=A4_LANDSCAPE', [{ name: 'file', filename: 'x.pdf', data: PDF }]);
      expect(pdf.statusCode, pdf.body).toBe(202);
      expect(pdf.json()).toMatchObject({ sourceType: 'PDF', canvas: 'A4_LANDSCAPE', purpose: 'BACKGROUND' });
      expect(assetQueue.jobs).toHaveLength(5);
      expect(assetQueue.jobs[0]).toEqual({ institutionId: INST_A, assetId: created[0] });
      // audit: purpose/type/canvas, never the file name
      const entries = await audits('design_asset.uploaded');
      expect(entries.at(-1)!.metadata).toEqual({ assetId: (pdf.json() as { id: string }).id, purpose: 'BACKGROUND', sourceType: 'PDF', canvas: 'A4_LANDSCAPE' });
      expect(JSON.stringify(entries)).not.toMatch(/secret-/);
      // B26: no filename, key or URL in the logs
      const all = logs.join('\n');
      expect(all).not.toMatch(/secret-logo|institutions\/|memory:\/\//);
      await clearUploads();
      await ownerQuery(`UPDATE design_assets SET status = 'PROCESSING', rejection_code = NULL WHERE id = $1`, [PROC_A]);
    });

    it('B8: renamed or unsupported files are 415 UNSUPPORTED_DESIGN_FILE with the export message; PDF is not a logo', async () => {
      await clearUploads();
      const bad: [string, Buffer, string][] = [
        ['gif', GIF, '?purpose=LOGO'],
        ['renamed docx', DOCX, '?purpose=BACKGROUND&canvas=A4_LANDSCAPE'],
        ['psd', Buffer.from('8BPS\x00\x01' + 'x'.repeat(30), 'latin1'), '?purpose=LOGO'],
        ['pdf as logo', PDF, '?purpose=LOGO'],
        ['text', Buffer.from('hello'), '?purpose=LOGO'],
      ];
      for (const [label, data, q] of bad) {
        const r = await upload(a, q, [{ name: 'file', filename: label.endsWith('docx') ? 'x.pdf' : 'x.png', data }]);
        expect(r.statusCode, label).toBe(415);
        expect(r.json()).toMatchObject({ error: { code: 'UNSUPPORTED_DESIGN_FILE' } });
        expect((r.json() as { error: { message: string } }).error.message).toMatch(/PDF or PNG/);
      }
      expect(keysOf()).toHaveLength(0);
    });

    it('B11 (API part): oversize 413; images declaring too many pixels 400 IMAGE_TOO_LARGE before any decoding', async () => {
      const big = await upload(a, '?purpose=LOGO', [{ name: 'file', filename: 'big.png', data: Buffer.concat([PNG(), Buffer.alloc(5000)]) }]);
      expect(big.statusCode).toBe(413);
      for (const [w, h] of [[7000, 100], [8000, 8000], [6000, 6001]] as const) {
        const r = await upload(a, '?purpose=LOGO', [{ name: 'file', filename: 'x.png', data: pngWithSize(w, h) }]);
        expect(r.statusCode, `${w}x${h}`).toBe(400);
        expect(errCode(r)).toBe('IMAGE_TOO_LARGE');
      }
      expect((await upload(a, '?purpose=LOGO', [{ name: 'file', filename: 'x.png', data: pngWithSize(6000, 6000) }])).statusCode).toBe(202); // 6000x6000 = exactly 36 MP is allowed
      await clearUploads();
    });

    it('rejects bad queries, empty and damaged files, multipart with extra parts, and non-multipart bodies', async () => {
      const f = [{ name: 'file', filename: 'l.png', data: PNG() }];
      expect(errCode(await upload(a, '', f))).toBe('INVALID_PURPOSE');
      expect(errCode(await upload(a, '?purpose=NOPE', f))).toBe('INVALID_PURPOSE');
      expect(errCode(await upload(a, '?purpose=BACKGROUND', f))).toBe('CANVAS_REQUIRED');
      expect(errCode(await upload(a, '?purpose=BACKGROUND&canvas=X', f))).toBe('INVALID_CANVAS');
      expect(errCode(await upload(a, '?purpose=LOGO&canvas=A4_LANDSCAPE', f))).toBe('INVALID_CANVAS');
      expect(errCode(await upload(a, '?purpose=LOGO&x=1', f))).toBe('UNKNOWN_PROPERTY');
      expect((await upload(a, '?purpose=LOGO', [{ name: 'file', filename: 'e.png', data: Buffer.alloc(0) }])).statusCode).toBe(400);
      expect((await upload(a, '?purpose=LOGO', [{ name: 'other', filename: 'l.png', data: PNG() }])).statusCode).toBe(400);
      expect((await upload(a, '?purpose=LOGO', [{ name: 'file', filename: 'l.png', data: PNG().subarray(0, 10) }])).statusCode).toBe(400); // PNG signature but no header
      const noIhdr = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(30)]);
      expect((await upload(a, '?purpose=LOGO', [{ name: 'file', filename: 'l.png', data: noIhdr }])).statusCode).toBe(400);
      expect((await upload(a, '?purpose=LOGO', [{ name: 'file', filename: 'l.svg', data: Buffer.from('<svg>no namespace</svg>') }])).statusCode).toBe(400);
      const asJson = await app.inject({ method: 'POST', url: '/api/v1/institution/design-assets?purpose=LOGO', headers: { ...a.headers, ...json }, payload: {} });
      expect(asJson.statusCode).toBe(415);
      expect(keysOf()).toHaveLength(0);
    });

    it('quotas: at most 5 PROCESSING (409 TOO_MANY_PENDING) and 100 kept (409 TOO_MANY_ASSETS)', async () => {
      await clearUploads();
      await ownerQuery(`DELETE FROM design_assets WHERE id = $1`, [PROC_A]); // PROC_A counted as one pending asset
      for (let i = 0; i < 5; i++) expect((await upload(a, '?purpose=LOGO', [{ name: 'file', filename: 'l.png', data: PNG() }])).statusCode).toBe(202);
      const sixth = await upload(a, '?purpose=LOGO', [{ name: 'file', filename: 'l.png', data: PNG() }]);
      expect(sixth.statusCode).toBe(409);
      expect(errCode(sixth)).toBe('TOO_MANY_PENDING');
      expect(keysOf()).toHaveLength(5);
      await ownerQuery(`UPDATE design_assets SET status = 'REJECTED', rejection_code = 'IMAGE_INVALID' WHERE status = 'PROCESSING'`);
      for (const k of keysOf()) storage.objects.delete(k);
      await ownerQuery(
        `INSERT INTO design_assets (id, institution_id, purpose, source_type, status, rejection_code)
         SELECT gen_random_uuid(), $1, 'LOGO', 'PNG', 'REJECTED', 'IMAGE_INVALID' FROM generate_series(1, 100 - (SELECT count(*) FROM design_assets WHERE institution_id = $1))`,
        [INST_A],
      );
      expect(errCode(await upload(a, '?purpose=LOGO', [{ name: 'file', filename: 'l.png', data: PNG() }]))).toBe('TOO_MANY_ASSETS');
      await clearUploads();
      await ownerQuery(`INSERT INTO design_assets (id, institution_id, purpose, source_type, status) VALUES ($1,$2,'LOGO','PNG','PROCESSING') ON CONFLICT DO NOTHING`, [PROC_A, INST_A]);
    });

    it('storage and queue failures: 503, nothing left behind', async () => {
      await clearUploads();
      storage.failPut = true;
      const noStore = await upload(a, '?purpose=LOGO', [{ name: 'file', filename: 'l.png', data: PNG() }]);
      storage.failPut = false;
      expect(noStore.statusCode).toBe(503);
      expect(errCode(noStore)).toBe('STORAGE_UNAVAILABLE');
      assetQueue.fail = true;
      const n = (await ownerQuery('SELECT count(*)::int AS n FROM design_assets')).rows[0] as { n: number };
      const noQueue = await upload(a, '?purpose=LOGO', [{ name: 'file', filename: 'l.png', data: PNG() }]);
      assetQueue.fail = false;
      expect(noQueue.statusCode).toBe(503);
      expect(errCode(noQueue)).toBe('QUEUE_UNAVAILABLE');
      expect((await ownerQuery('SELECT count(*)::int AS n FROM design_assets')).rows[0]).toEqual(n);
      expect(keysOf()).toHaveLength(0);
    });

    it('a suspended institution cannot upload (409)', async () => {
      await ownerQuery(`UPDATE institutions SET status = 'SUSPENDED' WHERE id = $1`, [INST_A]);
      expect(errCode(await upload(a, '?purpose=LOGO', [{ name: 'file', filename: 'l.png', data: PNG() }]))).toBe('INSTITUTION_SUSPENDED');
      await resetTheme();
    });

    it('429 over the uploads hourly limit', async () => {
      await ownerQuery('DELETE FROM rate_limit_counters');
      await clearUploads();
      const s = await loginAs(small, 'a@example.test');
      expect((await upload(s, '?purpose=LOGO', [{ name: 'file', filename: 'l.png', data: PNG() }], small)).statusCode).toBe(202);
      const r = await upload(s, '?purpose=LOGO', [{ name: 'file', filename: 'l.png', data: PNG() }], small);
      expect(r.statusCode).toBe(429);
      expect(r.headers['retry-after']).toBeDefined();
      await clearUploads();
      await ownerQuery('DELETE FROM rate_limit_counters');
    });

    it('GET one (signed URL only when READY, never a key), list with filters and paging, DELETE with ASSET_IN_USE', async () => {
      await clearUploads();
      const ready = await call(a, 'GET', `/design-assets/${BG_A}`);
      expect(ready.statusCode).toBe(200);
      const v = ready.json() as { status: string; url: string; sha256: string };
      expect(v.status).toBe('READY');
      expect(v.url).toContain('expires=300');
      expect(ready.body).not.toMatch(/output_key|outputKey|"source"/);
      expect(((await call(a, 'GET', `/design-assets/${PROC_A}`)).json() as { url?: string }).url).toBeUndefined();

      const all = (await call(a, 'GET', '/design-assets?limit=2')).json() as { items: { id: string }[]; nextCursor: string };
      expect(all.items).toHaveLength(2);
      expect(all.nextCursor).toBeTruthy();
      const next = (await call(a, 'GET', `/design-assets?limit=200&cursor=${all.nextCursor}`)).json() as { items: { id: string }[]; nextCursor: null };
      expect(next.items.length).toBeGreaterThan(0);
      expect(new Set([...all.items, ...next.items].map((i) => i.id)).size).toBe(all.items.length + next.items.length);
      expect(((await call(a, 'GET', '/design-assets?purpose=BACKGROUND')).json() as { items: { purpose: string }[] }).items.every((i) => i.purpose === 'BACKGROUND')).toBe(true);
      expect(((await call(a, 'GET', '/design-assets?status=PROCESSING')).json() as { items: { id: string }[] }).items.map((i) => i.id)).toContain(PROC_A);
      expect((await call(a, 'GET', '/design-assets?purpose=NOPE')).statusCode).toBe(400);

      // in use by a draft, then deletable once the draft is gone
      await resetDesigns();
      const t = tpl('id-classic');
      t.front.backgroundAssetId = BG_A;
      const d = await createDraft(a, { kind: 'ID_CARD', from: { template: t } });
      expect(errCode(await call(a, 'DELETE', `/design-assets/${BG_A}`))).toBe('ASSET_IN_USE');
      await call(a, 'DELETE', `/card-designs/${d.id}`);
      const n = (await audits('design_asset.deleted')).length;
      storage.objects.set(`institutions/${INST_A}/design-assets/${BG_A}.png`, { body: Buffer.from('x'), contentType: 'image/png' });
      expect((await call(a, 'DELETE', `/design-assets/${BG_A}`)).statusCode).toBe(204);
      expect(storage.objects.has(`institutions/${INST_A}/design-assets/${BG_A}.png`)).toBe(false);
      expect((await audits('design_asset.deleted'))).toHaveLength(n + 1);
      expect((await call(a, 'GET', `/design-assets/${BG_A}`)).statusCode).toBe(404);
      // restore for the remaining tests
      await ownerQuery(
        `INSERT INTO design_assets (id, institution_id, purpose, canvas, source_type, status, output_key, sha256)
         VALUES ($1,$2,'BACKGROUND','CR80_LANDSCAPE','PNG','READY',$3,repeat('a',64))`,
        [BG_A, INST_A, `institutions/${INST_A}/design-assets/${BG_A}.png`],
      );
    });
  });

  // ---------------------------------------------------------------------------------------------------------------
  describe('B23: another tenant gets 404 everywhere, with the same body as an unknown id', () => {
    it("A cannot read, edit, publish, discard, preview or reference B's designs, assets, types or previews", async () => {
      await resetDesigns();
      const bd = await createDraft(b, { kind: 'ID_CARD', from: { builtIn: 'id-classic' } });
      const bPreview = ((await call(b, 'POST', '/card-designs/preview', { kind: 'ID_CARD', template: tpl('id-classic') })).json() as { previewId: string }).previewId;
      const before = (await ownerQuery(`SELECT t::text FROM card_designs t WHERE institution_id = $1`, [INST_B])).rows;
      const bTheme = (await call(b, 'GET', '/theme')).json();
      const nB = await auditCount(INST_B);

      const unknown = async (m: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, body?: unknown) => {
        const mine = await call(a, m, path.replace('<id>', bd.id), body);
        const none = await call(a, m, path.replace('<id>', MISSING), body);
        return { mine, none };
      };
      for (const [m, path, body] of [
        ['GET', '/card-designs/<id>'],
        ['PUT', '/card-designs/<id>', { template: tpl('id-classic'), expectedRevision: 1 }],
        ['DELETE', '/card-designs/<id>'],
        ['POST', '/card-designs/<id>/publish', { expectedRevision: 1 }],
        ['GET', '/card-designs/previews/<id>'],
        ['GET', '/design-assets/<id>'],
        ['DELETE', '/design-assets/<id>'],
      ] as const) {
        const { mine, none } = await unknown(m, path.replace('<id>', '<id>'), body);
        expect(mine.statusCode, `${m} ${path}`).toBe(404);
        expect(mine.body).toBe(none.body);
      }
      expect((await call(a, 'GET', `/card-designs/previews/${bPreview}`)).statusCode).toBe(404);
      expect((await call(a, 'GET', `/design-assets/${BG_B}`)).statusCode).toBe(404);
      expect((await call(a, 'DELETE', `/design-assets/${BG_B}`)).statusCode).toBe(404);
      expect((await call(a, 'PATCH', '/theme', { logoAssetId: LOGO_B })).statusCode).toBe(404);

      // creating from, or pointing a template at, B's things
      expect((await call(a, 'POST', '/card-designs', { kind: 'ID_CARD', from: { designId: bd.id } })).statusCode).toBe(404);
      expect((await call(a, 'POST', '/card-designs', { kind: 'ID_CARD', credentialTypeId: TYPE_B, from: { builtIn: 'id-classic' } })).statusCode).toBe(404);
      const t = tpl('id-classic');
      t.front.backgroundAssetId = BG_B;
      expect((await call(a, 'POST', '/card-designs', { kind: 'ID_CARD', from: { template: t } })).statusCode).toBe(404);
      expect((await call(a, 'POST', '/card-designs/preview', { kind: 'ID_CARD', template: t })).statusCode).toBe(404);
      expect((await call(a, 'POST', '/card-designs/preview', { kind: 'ID_CARD', credentialTypeId: TYPE_B, template: tpl('id-classic') })).statusCode).toBe(404);
      expect((await call(a, 'POST', '/card-designs/revert', { kind: 'ID_CARD', credentialTypeId: TYPE_B })).statusCode).toBe(404);
      expect((await call(a, 'GET', `/card-designs/effective?kind=ID_CARD&credentialTypeId=${TYPE_B}`)).statusCode).toBe(404);
      const draftA = await createDraft(a, { kind: 'ID_CARD', from: { builtIn: 'id-classic' } });
      expect((await call(a, 'PUT', `/card-designs/${draftA.id}`, { template: t, expectedRevision: 1 })).statusCode).toBe(404);

      // lists show only the caller's rows; nothing of B changed
      const listed = (await call(a, 'GET', '/card-designs')).json() as { items: { id: string }[] };
      expect(listed.items.map((i) => i.id)).toEqual([draftA.id]);
      expect(((await call(a, 'GET', '/design-assets?limit=200')).json() as { items: { id: string }[] }).items.some((i) => i.id === BG_B)).toBe(false);
      expect((await ownerQuery(`SELECT t::text FROM card_designs t WHERE institution_id = $1`, [INST_B])).rows).toEqual(before);
      expect((await call(b, 'GET', '/theme')).json()).toEqual(bTheme);
      expect(await auditCount(INST_B)).toBe(nB);
      expect((await call(b, 'GET', `/card-designs/${bd.id}`)).statusCode).toBe(200);
      await resetDesigns();
    });
  });

  // ---------------------------------------------------------------------------------------------------------------
  describe('B25: every mutation is one audit entry and the chain stays valid', () => {
    it('verify-chain is valid after the whole run', async () => {
      const r = await app.inject({ method: 'GET', url: '/api/v1/audit-logs/verify-chain', headers: a.headers });
      expect(r.statusCode).toBe(200);
      expect(r.json()).toMatchObject({ valid: true });
      expect((r.json() as { entries: number }).entries).toBeGreaterThan(10);
      const b2 = await app.inject({ method: 'GET', url: '/api/v1/audit-logs/verify-chain', headers: b.headers });
      expect(b2.json()).toMatchObject({ valid: true });
    });

    it('B26: the logs hold no storage key, signed URL, token or file name', () => {
      const all = logs.join('\n');
      expect(all).not.toMatch(/memory:\/\/|institutions\/|secret-/);
    });
  });

  // ---------------------------------------------------------------------------------------------------------------
  describe('reinstate queues a card render (B16)', () => {
    it('suspend does not, reinstate does', async () => {
      const res = await app.inject({
        method: 'POST', url: '/api/v1/credentials', headers: { ...a.headers, ...json },
        payload: { holderId: H_A, credentialTypeCode: 'STUDENT_ID', attributes: { program: 'CS' } },
      });
      expect(res.statusCode, res.body).toBe(201);
      const id = (res.json() as { id: string }).id;
      cardRender.jobs.length = 0;
      const s = await app.inject({ method: 'POST', url: `/api/v1/credentials/${id}/suspend`, headers: { ...a.headers, ...json }, payload: { reason: 'check' } });
      expect(s.statusCode).toBe(200);
      expect(cardRender.jobs).toHaveLength(0);
      const r = await app.inject({ method: 'POST', url: `/api/v1/credentials/${id}/reinstate`, headers: a.headers });
      expect(r.statusCode).toBe(200);
      expect(cardRender.jobs).toEqual([{ institutionId: INST_A, credentialId: id }]);
    });
  });
});
