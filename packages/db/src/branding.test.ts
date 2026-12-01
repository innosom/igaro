// T-075 (ADR 0052): branding migration. Defaults for existing institutions (B3), the card_designs immutability trigger
// (B18), slot uniqueness, the composite type FK and column grants. Skipped when DATABASE_URL is unset.
import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { createHarness, databaseUrl, hasDatabase, type Harness } from './testing/harness.js';

const migrationsDir = new URL('../prisma/migrations/', import.meta.url);
const BRANDING = '20261201000000_branding_studio';

describe.skipIf(!hasDatabase)('branding migration: backfill of existing institutions (needs Postgres)', () => {
  const schema = `t075b_${randomBytes(4).toString('hex')}`;
  let c: pg.Client;

  beforeAll(async () => {
    c = new pg.Client({ connectionString: databaseUrl });
    await c.connect();
    await c.query(`CREATE SCHEMA "${schema}"`);
    await c.query(`SET search_path TO "${schema}"`);
    const dirs = readdirSync(migrationsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
    for (const d of dirs.filter((x) => x < BRANDING)) await c.query(readFileSync(new URL(`${d}/migration.sql`, migrationsDir), 'utf8'));
    // Institutions that exist BEFORE the migration, with mixed-case and low-contrast secondaries.
    const rows: [string, string, string, string][] = [
      ['11111111-1111-4111-8111-111111111111', 'dark', '#1D4ED8', '#0F172A'],
      ['22222222-2222-4222-8222-222222222222', 'pale', '#FFAA00', '#CCCCCC'],
      ['33333333-3333-4333-8333-333333333333', 'edge', '#123456', '#767676'],
      ['44444444-4444-4444-8444-444444444444', 'edge2', '#123456', '#777777'],
    ];
    for (const [id, slug, p, s] of rows) {
      await c.query(`INSERT INTO institutions (id, name, slug, primary_color, secondary_color, updated_at) VALUES ($1,$2,$2,$3,$4,now())`, [id, slug, p, s]);
    }
    await c.query(readFileSync(new URL(`${BRANDING}/migration.sql`, migrationsDir), 'utf8'));
  });

  afterAll(async () => {
    await c?.query('RESET search_path').catch(() => undefined);
    await c?.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => undefined);
    await c?.end();
  });

  it('keeps primary/secondary and derives the new fields per ADR 0052', async () => {
    const r = await c.query(
      `SELECT slug, primary_color, secondary_color, accent_color, text_color, background_color, heading_font, body_font, logo_dark_key
         FROM institutions ORDER BY slug`,
    );
    const by = Object.fromEntries(r.rows.map((x) => [x.slug, x]));
    expect(by.dark).toMatchObject({ primary_color: '#1D4ED8', secondary_color: '#0F172A', accent_color: '#1d4ed8', text_color: '#0f172a' });
    expect(by.pale).toMatchObject({ accent_color: '#ffaa00', text_color: '#111111' }); // #cccccc fails 4.5:1 on white
    expect(by.edge).toMatchObject({ text_color: '#767676' }); // 4.54:1 passes
    expect(by.edge2).toMatchObject({ text_color: '#111111' }); // 4.48:1 fails
    for (const x of r.rows) {
      expect(x).toMatchObject({ background_color: '#ffffff', heading_font: 'noto-sans', body_font: 'noto-sans', logo_dark_key: null });
    }
  });

  it('refuses bad colours and unknown fonts', async () => {
    const bad = async (sql: string) => {
      await c.query('SAVEPOINT s').catch(() => undefined);
      try {
        await c.query('BEGIN');
      } catch {
        // already in a transaction
      }
      try {
        await c.query(sql);
        return undefined;
      } catch (e) {
        return (e as { code?: string }).code;
      } finally {
        await c.query('ROLLBACK');
      }
    };
    expect(await bad(`UPDATE institutions SET accent_color = '#FFF000'`)).toBe('23514');
    expect(await bad(`UPDATE institutions SET text_color = 'red'`)).toBe('23514');
    expect(await bad(`UPDATE institutions SET heading_font = 'comic-sans'`)).toBe('23514');
  });
});

describe.skipIf(!hasDatabase)('card_designs rules (needs Postgres)', () => {
  let h: Harness;
  const TEMPLATE = JSON.stringify({ schema: 'igaro.card-design.v1' });
  const sha = 'c'.repeat(64);

  beforeAll(async () => {
    h = await createHarness('t075');
  });
  afterAll(async () => {
    await h?.close();
  });

  const insert = (c: pg.Client, o: { id: string; version: number; status?: string; kind?: string; typeId?: string | null; inst?: string }) =>
    c.query(
      `INSERT INTO card_designs (id, institution_id, kind, credential_type_id, version, status, template, template_sha256, published_at, archived_at)
       VALUES ($1,$2,$3,$4,$5,$6::card_design_status,$7,$8,
         CASE WHEN $6 = 'DRAFT' THEN NULL ELSE now() END, CASE WHEN $6 = 'ARCHIVED' THEN now() ELSE NULL END)`,
      [o.id, o.inst ?? h.A.institutionId, o.kind ?? 'CERTIFICATE', o.typeId ?? null, o.version, o.status ?? 'DRAFT', TEMPLATE, sha],
    );

  it('allows one DRAFT and one PUBLISHED per slot, and unique versions', async () => {
    await h.asTenant(h.A.institutionId, async (c) => {
      await insert(c, { id: h.uid(), version: 1, status: 'PUBLISHED' });
      await insert(c, { id: h.uid(), version: 2, status: 'DRAFT' });
      expect(await h.code(() => insert(c, { id: h.uid(), version: 3, status: 'DRAFT' }))).toBe('23505');
      expect(await h.code(() => insert(c, { id: h.uid(), version: 3, status: 'PUBLISHED' }))).toBe('23505');
      expect(await h.code(() => insert(c, { id: h.uid(), version: 2, status: 'ARCHIVED' }))).toBe('23505'); // version reuse
      await insert(c, { id: h.uid(), version: 3, status: 'ARCHIVED' }); // archived history is unlimited
      // A type-scoped slot is separate from the kind slot.
      await insert(c, { id: h.uid(), version: 1, status: 'DRAFT', typeId: h.A.typeId, kind: 'ID_CARD' });
    });
  });

  it("refuses another tenant's credential type (composite FK) and another tenant's institution (RLS)", async () => {
    await h.asTenant(h.A.institutionId, async (c) => {
      expect(await h.code(() => insert(c, { id: h.uid(), version: 1, kind: 'ID_CARD', typeId: h.B.typeId }))).toBe('23503');
      expect(await h.code(() => insert(c, { id: h.uid(), version: 1, inst: h.B.institutionId }))).toBe('42501');
    });
  });

  it('PUBLISHED and ARCHIVED rows are immutable except PUBLISHED -> ARCHIVED; only DRAFT rows can be deleted (as igaro_app)', async () => {
    await h.asTenant(h.A.institutionId, async (c) => {
      const pub = h.uid();
      const arch = h.uid();
      const draft = h.uid();
      await insert(c, { id: pub, version: 5, status: 'PUBLISHED' });
      await insert(c, { id: arch, version: 6, status: 'ARCHIVED' });
      await insert(c, { id: draft, version: 7, status: 'DRAFT' });

      const upd = (id: string, set: string) => () => c.query(`UPDATE card_designs SET ${set} WHERE id = $1`, [id]);
      expect(await h.code(upd(pub, `template = '{"x":1}'`))).toBe('23514');
      expect(await h.code(upd(pub, `template_sha256 = repeat('d',64)`))).toBe('23514');
      expect(await h.code(upd(pub, `revision = 9`))).toBe('23514');
      expect(await h.code(upd(arch, `template = '{"x":1}'`))).toBe('23514');
      expect(await h.code(upd(arch, `status = 'PUBLISHED', archived_at = NULL`))).toBe('23514');
      expect(await h.code(upd(draft, `status = 'ARCHIVED', published_at = now(), archived_at = now()`))).toBe('23514');
      expect(await h.code(upd(draft, `kind = 'ID_CARD'`))).toBe('42501'); // no column grant
      expect(await h.code(() => c.query(`DELETE FROM card_designs WHERE id = $1`, [pub]))).toBe('23001');
      expect(await h.code(() => c.query(`DELETE FROM card_designs WHERE id = $1`, [arch]))).toBe('23001');

      expect(await h.code(upd(draft, `template = '{"y":2}', revision = 2, updated_at = now()`))).toBeUndefined();
      expect(await h.code(upd(pub, `status = 'ARCHIVED', archived_at = now()`))).toBeUndefined(); // PUBLISHED -> ARCHIVED
      expect(await h.code(upd(draft, `status = 'PUBLISHED', published_by = NULL, published_at = now()`))).toBeUndefined();
      expect(await h.code(upd(draft, `status = 'ARCHIVED', archived_at = now()`))).toBeUndefined(); // the PUBLISHED -> ARCHIVED path
      const d2 = h.uid();
      await insert(c, { id: d2, version: 8, status: 'DRAFT' });
      expect(await h.code(() => c.query(`DELETE FROM card_designs WHERE id = $1`, [d2]))).toBeUndefined();
    });
  });

  it('the worker may read designs and update asset results, nothing more', async () => {
    const wsettings = { 'app.institution_id': h.A.institutionId };
    await h.asWorker(wsettings, async (c) => {
      expect((await c.query(`SELECT id FROM card_designs`)).rowCount).toBeGreaterThan(0);
      expect(await h.code(() => c.query(`UPDATE card_designs SET revision = 3`))).toBe('42501');
      expect(await h.code(() => c.query(`UPDATE design_assets SET status = 'REJECTED', rejection_code = 'SVG_UNSAFE', processed_at = now()`))).toBeUndefined();
      expect(await h.code(() => c.query(`UPDATE design_assets SET purpose = 'BACKGROUND'`))).toBe('42501');
      expect(await h.code(() => c.query(`INSERT INTO design_assets (id, institution_id, purpose, source_type) VALUES ($1,$2,'LOGO','PNG')`, [h.uid(), h.A.institutionId]))).toBe('42501');
      expect(await h.code(() => c.query(`DELETE FROM card_design_previews`))).toBeUndefined();
    });
  });

  it('asset consistency constraints', async () => {
    await h.asTenant(h.A.institutionId, async (c) => {
      const ins = (purpose: string, canvas: string | null, type: string) => () =>
        c.query(`INSERT INTO design_assets (id, institution_id, purpose, canvas, source_type) VALUES ($1,$2,$3,$4,$5)`, [h.uid(), h.A.institutionId, purpose, canvas, type]);
      expect(await h.code(ins('BACKGROUND', null, 'PNG'))).toBe('23514'); // backgrounds need a canvas
      expect(await h.code(ins('LOGO', 'CR80_LANDSCAPE', 'PNG'))).toBe('23514');
      expect(await h.code(ins('LOGO', null, 'PDF'))).toBe('23514'); // PDF only for backgrounds
      expect(await h.code(ins('BACKGROUND', 'A4_PORTRAIT', 'PDF'))).toBeUndefined();
    });
  });
});
