// design.asset.process against Postgres (T-076): scratch schema, igaro_worker role and RLS, in-memory storage. The Chrome
// cases at the end use a real browser and are skipped when none exists. Skipped without DATABASE_URL.
import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { createHarness, hasDatabase, type Harness } from '@igaro/db/testing';
import { failDesignAsset, runDesignAssetProcess, sweepFailedDesignAssets, type DesignAssetDeps } from './design-asset.js';
import { designAssetOutputKey, designAssetSourceKey, InvalidDesignAssetJobError } from './design-asset-job.js';
import { ChromeDesignAssetRenderer, type DesignAssetRenderer } from './design-asset-render.js';
import { MemoryWorkerStorage, StorageError, type WorkerObjectStorage } from './card-storage.js';
import { findChrome } from './config.js';
import { createLogger } from './logger.js';
import { buildPdf, solid } from './test-png.js';

const chrome = findChrome();
const url = process.env.DATABASE_URL;
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const FILENAME = 'my-secret-logo-name.svg';

describe.skipIf(!hasDatabase)('design.asset.process against Postgres', () => {
  let h: Harness;
  let pool: pg.Pool;
  const lines: string[] = [];
  const logger = createLogger('debug', { write: (s: string) => void lines.push(s) });
  const storage = new MemoryWorkerStorage();
  /** Returns a fixed 20 x 10 PNG; counts calls. */
  let rendered = 0;
  const fake: DesignAssetRenderer = {
    render: async () => {
      rendered += 1;
      return { png: solid(20, 10, [5, 6, 7]), width: 20, height: 10 };
    },
  };
  const deps = (renderer: DesignAssetRenderer, st: WorkerObjectStorage = storage): DesignAssetDeps => ({ pool, storage: st, renderer, logger, assumeRole: 'igaro_worker' });

  async function addAsset(opts: { institutionId?: string; purpose?: 'LOGO' | 'LOGO_DARK' | 'BACKGROUND'; canvas?: string | null; type?: string; source?: Buffer | null } = {}): Promise<{ id: string; institutionId: string }> {
    const id = h.uid();
    const institutionId = opts.institutionId ?? h.A.institutionId;
    const purpose = opts.purpose ?? 'LOGO';
    await h.owner.query(
      `INSERT INTO design_assets (id, institution_id, purpose, canvas, source_type, status, original_filename)
       VALUES ($1, $2, $3::design_asset_purpose, $4::design_canvas, $5::design_source_type, 'PROCESSING', $6)`,
      [id, institutionId, purpose, opts.canvas ?? (purpose === 'BACKGROUND' ? 'CR80_LANDSCAPE' : null), opts.type ?? 'PNG', FILENAME],
    );
    const src = opts.source === undefined ? solid(4, 4, [1, 2, 3]) : opts.source;
    if (src) await storage.put(designAssetSourceKey(institutionId, id), src, 'application/octet-stream');
    return { id, institutionId };
  }
  const row = async (id: string) =>
    (await h.owner.query<{ status: string; rejection_code: string | null; sha256: string | null; output_key: string | null; width_px: number | null; height_px: number | null; luminance_grid: unknown; processed_at: Date | null }>(
      `SELECT status, rejection_code, sha256, output_key, width_px, height_px, luminance_grid, processed_at FROM design_assets WHERE id = $1`, [id])).rows[0]!;
  const hasSource = (a: { id: string; institutionId: string }): boolean => storage.objects.has(designAssetSourceKey(a.institutionId, a.id));

  beforeAll(async () => {
    h = await createHarness('t076');
    pool = new pg.Pool({ connectionString: url, options: `-c search_path=${h.schema}`, max: 3 });
  }, 60000);
  afterAll(async () => {
    await pool?.end();
    await h?.close();
  });

  it('processes an upload: READY with the output key, size, sha256 of the output bytes, and the source deleted', async () => {
    const a = await addAsset();
    expect(await runDesignAssetProcess(deps(fake), { institutionId: a.institutionId, assetId: a.id })).toBe('ready');
    const r = await row(a.id);
    const key = designAssetOutputKey(a.institutionId, a.id, 'LOGO');
    expect([r.status, r.rejection_code, r.output_key, r.width_px, r.height_px]).toEqual(['READY', null, key, 20, 10]);
    const out = storage.objects.get(key)!;
    expect(out.contentType).toBe('image/png');
    expect(out.body.subarray(0, 8).equals(PNG_SIG)).toBe(true);
    expect(r.sha256).toBe(createHash('sha256').update(out.body).digest('hex'));
    expect(r.luminance_grid).toBeNull();
    expect(r.processed_at).not.toBeNull();
    expect(hasSource(a)).toBe(false);
  });

  it('puts each purpose under its documented key, and a background gets a luminance grid', async () => {
    const dark = await addAsset({ purpose: 'LOGO_DARK' });
    await runDesignAssetProcess(deps(fake), { institutionId: dark.institutionId, assetId: dark.id });
    expect((await row(dark.id)).output_key).toBe(`institutions/${dark.institutionId}/logo-dark/${dark.id}.png`);
    const bg = await addAsset({ purpose: 'BACKGROUND', canvas: 'CR80_LANDSCAPE' });
    const o = { w: 1082, h: 709 };
    const bgFake: DesignAssetRenderer = { render: async () => ({ png: solid(o.w, o.h, [255, 255, 255]), width: o.w, height: o.h }) };
    await runDesignAssetProcess(deps(bgFake), { institutionId: bg.institutionId, assetId: bg.id });
    const r = await row(bg.id);
    expect(r.output_key).toBe(`institutions/${bg.institutionId}/design-assets/${bg.id}.png`);
    const g = r.luminance_grid as { cellMm: number; cols: number; rows: number; min: number[]; max: number[] };
    expect([g.cellMm, g.cols, g.rows, g.min.length]).toEqual([1, 86, 54, 86 * 54]);
    expect(Math.min(...g.min)).toBe(10000);
    expect(hasSource(bg)).toBe(false);
  });

  it('rejects with a fixed code and deletes the source (renamed executable, wrong type)', async () => {
    const exe = await addAsset({ type: 'PNG', source: Buffer.concat([Buffer.from('MZ'), Buffer.alloc(300, 7)]) });
    expect(await runDesignAssetProcess(deps(fake), { institutionId: exe.institutionId, assetId: exe.id })).toBe('rejected');
    expect(await row(exe.id)).toMatchObject({ status: 'REJECTED', rejection_code: 'IMAGE_INVALID', output_key: null, sha256: null });
    expect(hasSource(exe)).toBe(false);
    const asSvg = await addAsset({ type: 'SVG', source: solid(4, 4, [0, 0, 0]) }); // a PNG that claims to be an SVG
    await runDesignAssetProcess(deps(fake), { institutionId: asSvg.institutionId, assetId: asSvg.id });
    expect((await row(asSvg.id)).rejection_code).toBe('SVG_INVALID');
    expect(hasSource(asSvg)).toBe(false);
    const script = await addAsset({ type: 'SVG', source: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><script>alert(1)</script></svg>') });
    await runDesignAssetProcess(deps(fake), { institutionId: script.institutionId, assetId: script.id });
    expect((await row(script.id)).rejection_code).toBe('SVG_UNSAFE');
    expect(hasSource(script)).toBe(false);
    expect([...storage.objects.keys()].some((k) => k.includes(exe.id) || k.includes(script.id))).toBe(false); // no output for rejects
  });

  it('rejects a source that is too large for storage, and a missing source, and deletes in both cases', async () => {
    const big = await addAsset({ source: Buffer.alloc(10 * 1024 * 1024 + 1, 1) });
    expect(await runDesignAssetProcess(deps(fake), { institutionId: big.institutionId, assetId: big.id })).toBe('rejected');
    expect((await row(big.id)).rejection_code).toBe('IMAGE_TOO_LARGE');
    expect(hasSource(big)).toBe(false);
    const gone = await addAsset({ type: 'PDF', purpose: 'BACKGROUND', source: null });
    expect(await runDesignAssetProcess(deps(fake), { institutionId: gone.institutionId, assetId: gone.id })).toBe('rejected');
    expect((await row(gone.id)).rejection_code).toBe('PDF_INVALID');
  });

  it('is idempotent: a retry of a finished asset renders nothing and only removes a leftover source', async () => {
    const a = await addAsset();
    await runDesignAssetProcess(deps(fake), { institutionId: a.institutionId, assetId: a.id });
    const before = await row(a.id);
    await storage.put(designAssetSourceKey(a.institutionId, a.id), Buffer.from('leftover'), 'application/octet-stream');
    rendered = 0;
    expect(await runDesignAssetProcess(deps(fake), { institutionId: a.institutionId, assetId: a.id })).toBe('skipped_done');
    expect(rendered).toBe(0);
    expect(await row(a.id)).toEqual(before);
    expect(hasSource(a)).toBe(false);
  });

  it('keeps the source on an infrastructure failure so the retry can work, then ends the asset on the last attempt', async () => {
    const a = await addAsset();
    const broken: DesignAssetRenderer = { render: () => Promise.reject(new Error('browser did not start: /secret/path')) };
    await expect(runDesignAssetProcess(deps(broken), { institutionId: a.institutionId, assetId: a.id })).rejects.toThrow();
    expect((await row(a.id)).status).toBe('PROCESSING');
    expect(hasSource(a)).toBe(true);
    // the retry succeeds
    expect(await runDesignAssetProcess(deps(fake), { institutionId: a.institutionId, assetId: a.id })).toBe('ready');
    // last attempt failed for good: the asset is ended, never stuck PROCESSING
    const b = await addAsset({ type: 'SVG', source: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>') });
    await failDesignAsset(deps(broken), { institutionId: b.institutionId, assetId: b.id });
    expect(await row(b.id)).toMatchObject({ status: 'REJECTED', rejection_code: 'SVG_INVALID' });
    expect(hasSource(b)).toBe(false);
    const p = await addAsset({ type: 'PDF', purpose: 'BACKGROUND' });
    await failDesignAsset(deps(broken), { institutionId: p.institutionId, assetId: p.id });
    expect((await row(p.id)).rejection_code).toBe('PDF_TOO_COMPLEX');
  });

  it('removes its output when the admin deleted the asset while it was processing', async () => {
    const a = await addAsset();
    const deleting: DesignAssetRenderer = {
      render: async (i) => {
        await h.owner.query(`DELETE FROM design_assets WHERE id = $1`, [a.id]);
        return fake.render(i);
      },
    };
    expect(await runDesignAssetProcess(deps(deleting), { institutionId: a.institutionId, assetId: a.id })).toBe('ready');
    expect(storage.objects.has(designAssetOutputKey(a.institutionId, a.id, 'LOGO'))).toBe(false);
    expect(hasSource(a)).toBe(false);
  });

  it('skips an asset that does not exist and deletes nothing (no row matched)', async () => {
    const id = h.uid();
    await storage.put(designAssetSourceKey(h.A.institutionId, id), Buffer.from('x'), 'application/octet-stream');
    expect(await runDesignAssetProcess(deps(fake), { institutionId: h.A.institutionId, assetId: id })).toBe('skipped_missing');
    await failDesignAsset(deps(fake), { institutionId: h.A.institutionId, assetId: id });
    expect(storage.objects.has(designAssetSourceKey(h.A.institutionId, id))).toBe(true);
  });

  it('removes its fresh output when the row was REJECTED (not only deleted) while it worked', async () => {
    const a = await addAsset();
    const rejecting: DesignAssetRenderer = {
      render: async (i) => {
        await h.owner.query(`UPDATE design_assets SET status = 'REJECTED', rejection_code = 'IMAGE_INVALID' WHERE id = $1`, [a.id]);
        return fake.render(i);
      },
    };
    await runDesignAssetProcess(deps(rejecting), { institutionId: a.institutionId, assetId: a.id });
    expect(storage.objects.has(designAssetOutputKey(a.institutionId, a.id, 'LOGO'))).toBe(false);
    expect((await row(a.id)).status).toBe('REJECTED');
  });

  it('sweeps assets whose job FAILED without our handler ending them (expired, process died)', async () => {
    const schema = `pgboss_t076s_${Math.random().toString(36).slice(2, 8)}`;
    const a = await addAsset();
    const other = await addAsset();
    await h.owner.query(`CREATE SCHEMA "${schema}"`);
    try {
      await h.owner.query(`CREATE TABLE "${schema}".job (id uuid DEFAULT gen_random_uuid(), name text, data jsonb, state text, completed_on timestamptz)`);
      const ins = (id: string, state: string): Promise<unknown> =>
        h.owner.query(`INSERT INTO "${schema}".job (name, data, state, completed_on) VALUES ('design.asset.process', $1::jsonb, $2, now())`, [
          JSON.stringify({ institutionId: a.institutionId, assetId: id }), state,
        ]);
      await ins(a.id, 'failed');
      await ins(other.id, 'completed'); // only FAILED jobs are swept
      expect(await sweepFailedDesignAssets(deps(fake), schema)).toBe(1);
      expect(await row(a.id)).toMatchObject({ status: 'REJECTED', rejection_code: 'IMAGE_INVALID' });
      expect(hasSource(a)).toBe(false);
      expect((await row(other.id)).status).toBe('PROCESSING');
      expect(hasSource(other)).toBe(true);
      await expect(sweepFailedDesignAssets(deps(fake), 'bad;schema')).rejects.toThrow();
    } finally {
      await h.owner.query(`DROP SCHEMA "${schema}" CASCADE`);
    }
  });

  it('is tenant scoped: another institution cannot process (or even see) this asset', async () => {
    const a = await addAsset();
    rendered = 0;
    expect(await runDesignAssetProcess(deps(fake), { institutionId: h.B.institutionId, assetId: a.id })).toBe('skipped_missing');
    expect(rendered).toBe(0);
    expect((await row(a.id)).status).toBe('PROCESSING');
    expect(hasSource(a)).toBe(true); // tenant A's quarantine object is untouched
    await expect(failDesignAsset(deps(fake), { institutionId: h.B.institutionId, assetId: a.id })).resolves.toBeUndefined();
    expect((await row(a.id)).status).toBe('PROCESSING');
    await runDesignAssetProcess(deps(fake), { institutionId: a.institutionId, assetId: a.id });
  });

  it('refuses a malformed job and has only the column grants it needs', async () => {
    await expect(runDesignAssetProcess(deps(fake), { institutionId: 'x', assetId: 'y' })).rejects.toBeInstanceOf(InvalidDesignAssetJobError);
    await h.asWorker({ 'app.institution_id': h.A.institutionId }, async (c) => {
      expect(await h.code(() => c.query(`SELECT id, purpose, canvas, source_type, status FROM design_assets`))).toBeUndefined();
      expect(await h.code(() => c.query(`SELECT original_filename FROM design_assets`))).toBe('42501'); // never needs a file name
      expect(await h.code(() => c.query(`SELECT sha256, rejection_code FROM design_assets`))).toBe('42501'); // writes them, never reads them
      expect(await h.code(() => c.query(`UPDATE design_assets SET purpose = 'LOGO_DARK'`))).toBe('42501');
      expect(await h.code(() => c.query(`UPDATE design_assets SET original_filename = 'x'`))).toBe('42501');
      expect(await h.code(() => c.query(`DELETE FROM design_assets`))).toBe('42501');
      expect(await h.code(() => c.query(`INSERT INTO design_assets (id, institution_id, purpose, source_type) VALUES ($1,$2,'LOGO','PNG')`, [h.uid(), h.A.institutionId]))).toBe('42501');
    });
  });

  it('never logs a file name, bytes, a storage key or parser text', async () => {
    const bad = await addAsset({ type: 'SVG', source: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><script>steal('${FILENAME}')</script></svg>`) });
    await runDesignAssetProcess(deps(fake), { institutionId: bad.institutionId, assetId: bad.id });
    const text = lines.join('\n');
    expect(text).toContain('SVG_UNSAFE'); // the fixed code is logged
    for (const s of [FILENAME, 'steal', 'script', 'institutions/', '/source', 'Error:']) expect(text).not.toContain(s);
  });

  it('cannot read a source that storage fails on: the error propagates (retry) and the row stays PROCESSING', async () => {
    const a = await addAsset();
    const flaky: WorkerObjectStorage = {
      get: () => Promise.reject(new StorageError()),
      put: (k, b, c) => storage.put(k, b, c),
      delete: (k) => storage.delete(k),
      list: (p) => storage.list(p),
    };
    await expect(runDesignAssetProcess(deps(fake, flaky), { institutionId: a.institutionId, assetId: a.id })).rejects.toBeInstanceOf(StorageError);
    expect((await row(a.id)).status).toBe('PROCESSING');
    expect(hasSource(a)).toBe(true);
  });

  describe.skipIf(!chrome)('with headless Chrome', () => {
    const renderer = new ChromeDesignAssetRenderer({ executablePath: chrome ?? '/nonexistent', noSandbox: process.env.CHROME_NO_SANDBOX !== 'false' });

    it('processes a real PNG logo end to end, and a PDF with JavaScript as a background', async () => {
      const logo = await addAsset({ source: solid(2400, 600, [10, 20, 30]) });
      expect(await runDesignAssetProcess(deps(renderer), { institutionId: logo.institutionId, assetId: logo.id })).toBe('ready');
      expect(await row(logo.id)).toMatchObject({ status: 'READY', width_px: 1200, height_px: 300 });
      expect(hasSource(logo)).toBe(false);
      const pdf = await addAsset({ type: 'PDF', purpose: 'BACKGROUND', canvas: 'A4_LANDSCAPE', source: buildPdf({ javascript: true, width: 841.89, height: 595.28 }) });
      expect(await runDesignAssetProcess(deps(renderer), { institutionId: pdf.institutionId, assetId: pdf.id })).toBe('ready');
      const r = await row(pdf.id);
      expect([r.width_px, r.height_px]).toEqual([3508, 2480]);
      expect((r.luminance_grid as { cellMm: number }).cellMm).toBe(2);
      expect(hasSource(pdf)).toBe(false);
    }, 120_000);

    it('rejects a hostile SVG and an encrypted PDF, deleting the source', async () => {
      const svg = await addAsset({ type: 'SVG', source: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9" onload="alert(1)"><rect width="9" height="9"/></svg>') });
      await runDesignAssetProcess(deps(renderer), { institutionId: svg.institutionId, assetId: svg.id });
      expect((await row(svg.id)).rejection_code).toBe('SVG_UNSAFE');
      expect(hasSource(svg)).toBe(false);
      const pdf = await addAsset({ type: 'PDF', purpose: 'BACKGROUND', source: buildPdf({ encrypt: true }) });
      await runDesignAssetProcess(deps(renderer), { institutionId: pdf.institutionId, assetId: pdf.id });
      expect((await row(pdf.id)).rejection_code).toBe('PDF_ENCRYPTED');
      expect(hasSource(pdf)).toBe(false);
    }, 120_000);
  });
});
