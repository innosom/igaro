// T-099 (ADR 0067): the platform_* functions refuse anything but platform scope, are not executable by PUBLIC, and
// expose no IP, token or key columns. Skipped when DATABASE_URL is unset. Scratch schema, dropped afterwards.
import { readdirSync, readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';

const url = process.env.DATABASE_URL;
const migrationsDir = new URL('../prisma/migrations/', import.meta.url);
const A = '11111111-1111-4111-8111-111111111111';
const FUNCS = [
  'platform_guard',
  'platform_stats',
  'platform_alerts',
  'platform_institution_admins',
  'platform_institutions',
];

describe.skipIf(!url)('platform functions (needs Postgres at DATABASE_URL)', () => {
  const schema = `t099_${randomBytes(4).toString('hex')}`;
  let c: pg.Client;

  const asApp = async <T>(settings: Record<string, string>, fn: () => Promise<T>): Promise<T> => {
    await c.query('BEGIN');
    try {
      for (const [k, v] of Object.entries(settings)) await c.query('SELECT set_config($1, $2, true)', [k, v]);
      await c.query('SET LOCAL ROLE igaro_app');
      return await fn();
    } finally {
      await c.query('ROLLBACK');
    }
  };

  beforeAll(async () => {
    c = new pg.Client({ connectionString: url });
    await c.connect();
    await c.query(`CREATE SCHEMA "${schema}"`);
    await c.query(`SET search_path TO "${schema}"`);
    const dirs = readdirSync(migrationsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
    for (const d of dirs) await c.query(readFileSync(new URL(`${d}/migration.sql`, migrationsDir), 'utf8'));
    await c.query(`GRANT USAGE ON SCHEMA "${schema}" TO igaro_app`);
    await c.query(`INSERT INTO institutions (id, name, slug, updated_at) VALUES ($1, 'A', 'a', now())`, [A]);
  });

  afterAll(async () => {
    if (!c) return;
    await c.query('ROLLBACK').catch(() => undefined);
    await c.query('RESET search_path');
    await c.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await c.end();
  });

  it('every function is SECURITY INVOKER with a pinned search_path (except the guard) and no PUBLIC execute', async () => {
    const r = await c.query<{ proname: string; prosecdef: boolean; cfg: string[] | null; public_exec: boolean; app_exec: boolean }>(
      `SELECT p.proname, p.prosecdef, p.proconfig AS cfg,
              has_function_privilege('public', p.oid, 'EXECUTE') AS public_exec,
              has_function_privilege('igaro_app', p.oid, 'EXECUTE') AS app_exec
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = $1 AND p.proname = ANY($2)`,
      [schema, FUNCS],
    );
    expect(r.rows.map((x) => x.proname).sort()).toEqual([...FUNCS].sort());
    for (const f of r.rows) {
      expect(f.public_exec, f.proname).toBe(false);
      expect(f.app_exec, f.proname).toBe(true);
      expect(f.cfg?.some((s) => s.startsWith('search_path=')), f.proname).toBe(true);
      expect(f.prosecdef, f.proname).toBe(false);
    }
  });

  it('refuses tenant scope and no scope, allows platform scope', async () => {
    const calls = [
      `SELECT platform_stats()`,
      `SELECT * FROM platform_alerts(5)`,
      `SELECT * FROM platform_institutions(NULL, NULL, NULL, NULL, 10)`,
      `SELECT * FROM platform_institution_admins('${A}')`,
    ];
    for (const q of calls) {
      await expect(asApp({ 'app.institution_id': A }, () => c.query(q)), q).rejects.toMatchObject({ code: '42501' });
      await expect(asApp({}, () => c.query(q)), q).rejects.toMatchObject({ code: '42501' });
      await asApp({ 'app.is_platform_admin': 'true' }, () => c.query(q));
    }
  });

  it('result columns hold no IP, token, hash or key material', async () => {
    const r = await c.query<{ proname: string; cols: string[] | null }>(
      `SELECT p.proname, p.proargnames AS cols FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = $1 AND p.proname = ANY($2)`,
      [schema, FUNCS],
    );
    for (const f of r.rows) {
      expect((f.cols ?? []).join(','), f.proname).not.toMatch(/ip|agent|token|hash|key_|private|password|holder/i);
    }
  });
});
