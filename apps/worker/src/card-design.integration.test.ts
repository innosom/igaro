// Published designs, card.rerender_scope and card.preview against Postgres (T-077): scratch schema, igaro_worker role and
// RLS. The Chrome case at the end renders a custom design with a background through real headless Chrome and decodes the
// QR from the stored PNG; it is skipped when no browser exists. Skipped without DATABASE_URL. All values are test-only.
import { createHash, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { createHarness, hasDatabase, type Harness } from '@igaro/db/testing';
import { BUILT_INS, cloneTemplate, templateSha256, type Template } from '@igaro/card-design';
import { runCardRender, ChromeCardRenderer, type CardRenderer, type RenderRequest } from './card-render.js';
import { runCardRerender } from './card-rerender.js';
import { runCardPreview, sweepExpiredPreviews } from './card-preview.js';
import { cardStorageKeys, cardRenderSingletonKey, CARD_RENDER_QUEUE } from './card-render-job.js';
import { previewStorageKeys } from './card-design-job.js';
import { createFontLoader } from './card-fonts.js';
import { MemoryWorkerStorage } from './card-storage.js';
import { CANVAS_OUTPUT } from './design-asset-render.js';
import { findChrome } from './config.js';
import { TEST_CHROME_TIMEOUT_MS, withLaunchRetry } from './chrome-test-util.js';
import { createLogger } from './logger.js';
import { decodeQrFromPng } from './test-qr.js';
import { encodePng, solid } from './test-png.js';

const chrome = findChrome();
const url = process.env.DATABASE_URL;
const sha = (b: Buffer): string => createHash('sha256').update(b).digest('hex');
const builtIn = (id: string): Template => cloneTemplate(BUILT_INS.find((b) => b.id === id)!.template);

describe.skipIf(!hasDatabase)('published designs, re-render and previews against Postgres', () => {
  let h: Harness;
  let pool: pg.Pool;
  const lines: string[] = [];
  const logger = createLogger('debug', { write: (s: string) => void lines.push(s) });
  const storage = new MemoryWorkerStorage();
  const fonts = createFontLoader({ dir: '/nonexistent-card-fonts' });
  const photo = solid(40, 50, [200, 30, 30]);
  const seen: RenderRequest[] = [];
  const fake: CardRenderer = {
    render: (req) => (seen.push(req), Promise.resolve({ png: solid(8, 8, [1, 2, 3]), backPng: req.hasBack ? solid(8, 8, [4, 5, 6]) : null, pdf: req.pdf ? Buffer.from('%PDF-fake') : null, blockedRequests: 0, fit: { shrunk: 0, truncated: 0 } })),
  };
  const deps = (renderer: CardRenderer = fake) => ({ pool, storage, renderer, verifyBaseUrl: 'https://verify.igaro.app', fonts, logger, assumeRole: 'igaro_worker' });

  let idTypeA2: string; // a second ID card type of A
  let certTypeA: string;
  let holderId: string;

  async function addType(institutionId: string, code: string, kind: 'ID_CARD' | 'CERTIFICATE'): Promise<string> {
    const id = h.uid();
    await h.owner.query(`INSERT INTO credential_types (id, institution_id, code, name, kind, updated_at) VALUES ($1,$2,$3,$4,$5::credential_kind,now())`, [id, institutionId, code, `Type ${code}`, kind]);
    return id;
  }

  async function addCredential(opts: { institutionId?: string; typeId: string; status?: 'ACTIVE' | 'SUSPENDED' | 'DRAFT'; expired?: boolean; photoSha?: string }): Promise<string> {
    const id = h.uid();
    const institutionId = opts.institutionId ?? h.A.institutionId;
    const t = institutionId === h.A.institutionId ? h.A : h.B;
    const payload = {
      schemaVersion: 'igaro.credential.v1', credentialId: id, credentialNumber: 'IG-D-1', institutionId, issuerKeyId: t.kid, credentialType: 'T',
      holder: { fullName: 'Ada Lovelace', externalId: 'S-1', photoSha256: opts.photoSha ?? sha(photo) },
      attributes: { program: 'Mathematics' }, issuedAt: '2026-11-26T10:00:00.000Z', expiresAt: null, salt: randomBytes(32).toString('base64url'),
    };
    const status = opts.status ?? 'ACTIVE';
    await h.owner.query('BEGIN');
    try {
      await h.owner.query(
        `INSERT INTO credentials (id, institution_id, holder_id, type_id, credential_number, status, payload, data_hash,
           issuer_kid, signature, verification_token, holder_token_hash, issued_at, expires_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6::credential_status,$7,'h',$8,'s',$9,$10,now(),$11,now())`,
        [id, institutionId, institutionId === h.A.institutionId ? holderId : t.holderId, opts.typeId, `IG-${id.slice(-8)}`, status === 'SUSPENDED' ? 'ACTIVE' : status, JSON.stringify(payload), t.kid,
          randomBytes(16).toString('base64url'), `hh-${id}`, opts.expired ? new Date(Date.now() - 86_400_000) : null],
      );
      if (status !== 'DRAFT') await h.owner.query(`INSERT INTO credential_events (id, institution_id, credential_id, type) VALUES ($1,$2,$3,'ISSUED')`, [h.uid(), institutionId, id]);
      await h.owner.query('COMMIT');
    } catch (e) {
      await h.owner.query('ROLLBACK');
      throw e;
    }
    if (status === 'SUSPENDED') {
      await h.owner.query('BEGIN');
      await h.owner.query(`INSERT INTO credential_events (id, institution_id, credential_id, type) VALUES ($1,$2,$3,'SUSPENDED')`, [h.uid(), institutionId, id]);
      await h.owner.query(`UPDATE credentials SET status = 'SUSPENDED' WHERE id = $1`, [id]);
      await h.owner.query('COMMIT');
    }
    return id;
  }

  async function publish(opts: { institutionId?: string; kind: 'ID_CARD' | 'CERTIFICATE'; typeId?: string | null; template: Template; version?: number; status?: 'PUBLISHED' | 'ARCHIVED' }): Promise<string> {
    const id = h.uid();
    await h.owner.query(
      `INSERT INTO card_designs (id, institution_id, kind, credential_type_id, version, status, template, template_sha256, published_at, archived_at)
       VALUES ($1,$2,$3::credential_kind,$4,$5,$6::card_design_status,$7::jsonb,$8, now(), CASE WHEN $6 = 'ARCHIVED' THEN now() END)`,
      [id, opts.institutionId ?? h.A.institutionId, opts.kind, opts.typeId ?? null, opts.version ?? 100 + Math.floor(Math.random() * 1e6), opts.status ?? 'PUBLISHED', JSON.stringify(opts.template), templateSha256(opts.template)],
    );
    return id;
  }

  beforeAll(async () => {
    h = await createHarness('t077');
    pool = new pg.Pool({ connectionString: url, options: `-c search_path=${h.schema}`, max: 3 });
    holderId = h.A.holderId;
    const key = `institutions/${h.A.institutionId}/holders/${holderId}/photo/p.png`;
    await storage.put(key, photo, 'image/png');
    await h.owner.query(`UPDATE credential_holders SET photo_key = $1, photo_sha256 = $2 WHERE id = $3`, [key, sha(photo), holderId]);
    idTypeA2 = await addType(h.A.institutionId, 'STAFF_ID', 'ID_CARD');
    certTypeA = await addType(h.A.institutionId, 'DIPLOMA', 'CERTIFICATE');
    // the seeded rows are DRAFT designs and an ACTIVE credential of the base type; they must not matter below
    await h.owner.query(`DELETE FROM card_designs WHERE institution_id IN ($1,$2) AND status = 'DRAFT'`, [h.A.institutionId, h.B.institutionId]);
  }, 60000);

  afterAll(async () => {
    await pool?.end();
    await h?.close();
  });

  describe('which design draws a card', () => {
    const render = async (credId: string, institutionId = h.A.institutionId): Promise<RenderRequest> => {
      seen.length = 0;
      expect(await runCardRender(deps(), { institutionId, credentialId: credId })).toBe('rendered');
      return seen[0]!;
    };

    it('uses the built-in default when nothing is published', async () => {
      const c = await addCredential({ typeId: h.A.typeId });
      const r = await render(c);
      expect(r).toMatchObject({ canvas: 'CR80_LANDSCAPE', hasBack: false, pdf: true });
      expect(r.html).toContain('data-id="header"'); // id-classic
      expect(lines.join('\n')).toContain('"design":"builtin"');
    });

    it('type design wins over kind design, which wins over the built-in; archived designs are ignored', async () => {
      const kindDesign = await publish({ kind: 'ID_CARD', template: builtIn('id-band') });
      const typeDesign = await publish({ kind: 'ID_CARD', typeId: idTypeA2, template: builtIn('id-portrait') });
      const base = await addCredential({ typeId: h.A.typeId }); // no type design: the kind design
      const staff = await addCredential({ typeId: idTypeA2 }); // its own design
      const cert = await addCredential({ typeId: certTypeA }); // another kind: still the built-in
      const rBase = await render(base);
      expect(rBase.html).toContain('data-id="band"');
      expect(rBase.canvas).toBe('CR80_LANDSCAPE');
      const rStaff = await render(staff);
      expect(rStaff.canvas).toBe('CR80_PORTRAIT');
      expect(rStaff.html).toContain('@page { size: 54mm 85.6mm');
      const rCert = await render(cert);
      expect(rCert.canvas).toBe('A4_LANDSCAPE');
      expect(rCert.html).toContain('Verify only at verify.igaro.app');
      // revert: archive the type design, the kind design applies again
      await h.owner.query(`UPDATE card_designs SET status = 'ARCHIVED', archived_at = now() WHERE id = $1`, [typeDesign]);
      expect((await render(staff)).canvas).toBe('CR80_LANDSCAPE');
      await h.owner.query(`UPDATE card_designs SET status = 'ARCHIVED', archived_at = now() WHERE id = $1`, [kindDesign]);
      expect((await render(base)).html).toContain('data-id="header"');
    });

    it("another institution's published design never applies (RLS), and the worker role cannot write designs", async () => {
      await publish({ institutionId: h.B.institutionId, kind: 'ID_CARD', template: builtIn('id-band') });
      const c = await addCredential({ typeId: h.A.typeId });
      expect((await render(c)).html).toContain('data-id="header"');
      await h.asWorker({ 'app.institution_id': h.A.institutionId }, async (cx) => {
        expect(await h.code(() => cx.query(`UPDATE card_designs SET status = 'ARCHIVED'`))).toBe('42501');
        expect(await h.code(() => cx.query(`DELETE FROM card_designs`))).toBe('42501');
        expect(await h.code(() => cx.query(`UPDATE design_assets SET output_key = 'x/y' WHERE false`))).toBeUndefined();
      });
      await h.owner.query(`UPDATE card_designs SET status = 'ARCHIVED', archived_at = now() WHERE institution_id = $1 AND status = 'PUBLISHED'`, [h.B.institutionId]);
    });

    it('draws the background of a READY asset, and draws the design without it once the asset is rejected', async () => {
      const assetId = h.uid();
      const outKey = `institutions/${h.A.institutionId}/design-assets/${assetId}.png`;
      await h.owner.query(
        `INSERT INTO design_assets (id, institution_id, purpose, canvas, source_type, status, output_key, sha256)
         VALUES ($1,$2,'BACKGROUND','CR80_LANDSCAPE','PNG','READY',$3,repeat('b',64))`,
        [assetId, h.A.institutionId, outKey],
      );
      await storage.put(outKey, solid(20, 10, [10, 120, 60]), 'image/png');
      const t = builtIn('id-band');
      t.front.backgroundAssetId = assetId;
      const d = await publish({ kind: 'ID_CARD', template: t });
      const c = await addCredential({ typeId: h.A.typeId });
      expect((await render(c)).html).toContain('class="bg"');
      await h.owner.query(`UPDATE design_assets SET status = 'REJECTED', rejection_code = 'IMAGE_INVALID' WHERE id = $1`, [assetId]);
      const r = await render(c);
      expect(r.html).not.toContain('class="bg"');
      expect(r.html).toContain('data-id="band"');
      // a design that references a foreign asset id is drawn without it, never with the other tenant's file
      const foreignKey = `institutions/${h.B.institutionId}/design-assets/${assetId}.png`;
      await storage.put(foreignKey, solid(20, 10, [9, 9, 9]), 'image/png');
      await h.owner.query(`UPDATE design_assets SET status = 'READY', rejection_code = NULL, output_key = $2 WHERE id = $1`, [assetId, foreignKey]);
      expect((await render(c)).html).not.toContain('class="bg"');
      await h.owner.query(`UPDATE card_designs SET status = 'ARCHIVED', archived_at = now() WHERE id = $1`, [d]);
    });
  });

  describe('card.rerender_scope', () => {
    const sender = () => {
      const sent: { name: string; id: string; inst: string; key: string }[] = [];
      return {
        sent,
        send: (name: string, data: object, o: Record<string, unknown>) => {
          const d = data as { credentialId: string; institutionId: string };
          sent.push({ name, id: d.credentialId, inst: d.institutionId, key: String(o.singletonKey) });
          return Promise.resolve('job');
        },
      };
    };
    let idBase: string; // ACTIVE, base ID type
    let idStaff: string; // ACTIVE, ID type with its own published design
    let certOne: string; // ACTIVE certificate
    const notQueued: string[] = [];
    let otherTenant: string;
    let staffDesign: string;

    beforeAll(async () => {
      idBase = await addCredential({ typeId: h.A.typeId });
      idStaff = await addCredential({ typeId: idTypeA2 });
      certOne = await addCredential({ typeId: certTypeA });
      notQueued.push(await addCredential({ typeId: h.A.typeId, status: 'SUSPENDED' }), await addCredential({ typeId: h.A.typeId, status: 'DRAFT' }), await addCredential({ typeId: h.A.typeId, expired: true }));
      otherTenant = await addCredential({ institutionId: h.B.institutionId, typeId: h.B.typeId });
      staffDesign = await publish({ kind: 'ID_CARD', typeId: idTypeA2, template: builtIn('id-portrait') });
    });

    const idsOf = (s: ReturnType<typeof sender>): Set<string> => new Set(s.sent.map((x) => x.id));
    const run = (s: ReturnType<typeof sender>, scope: { kind: 'ID_CARD' | 'CERTIFICATE' | null; credentialTypeId?: string | null }) =>
      runCardRerender({ pool, sender: s, logger, assumeRole: 'igaro_worker', pageSize: 2 }, { institutionId: h.A.institutionId, kind: scope.kind, credentialTypeId: scope.credentialTypeId ?? null });

    it('kind scope: every ACTIVE unexpired credential of the kind, except types with their own design', async () => {
      const s = sender();
      const res = await run(s, { kind: 'ID_CARD' });
      const ids = idsOf(s);
      expect(ids.has(idBase)).toBe(true);
      expect(ids.has(h.A.credentialId)).toBe(true); // the seeded ACTIVE credential of the base ID type
      expect(ids.has(idStaff)).toBe(false); // STAFF_ID has its own published design: unchanged by a kind publish
      expect(ids.has(certOne)).toBe(false); // other kind
      for (const n of notQueued) expect(ids.has(n)).toBe(false); // suspended, draft, expired
      expect(ids.has(otherTenant)).toBe(false); // RLS: never another institution
      expect(res.enqueued).toBe(s.sent.length);
      for (const x of s.sent) {
        expect(x).toMatchObject({ name: CARD_RENDER_QUEUE, inst: h.A.institutionId, key: cardRenderSingletonKey(x.id) });
      }
    });

    it('type scope: only that type, even though it has its own design', async () => {
      const s = sender();
      await run(s, { kind: 'ID_CARD', credentialTypeId: idTypeA2 });
      const ids = idsOf(s);
      expect(ids.has(idStaff)).toBe(true);
      expect(ids.has(idBase) || ids.has(certOne)).toBe(false);
      const types = (await h.owner.query<{ type_id: string }>(`SELECT DISTINCT type_id FROM credentials WHERE id = ANY($1::uuid[])`, [[...ids]])).rows;
      expect(types.map((r) => r.type_id)).toEqual([idTypeA2]);
    });

    it('theme scope (no kind): every kind and every type, still only ACTIVE and unexpired', async () => {
      const s = sender();
      await run(s, { kind: null });
      const ids = idsOf(s);
      for (const id of [idBase, idStaff, certOne, h.A.credentialId]) expect(ids.has(id)).toBe(true);
      for (const n of notQueued) expect(ids.has(n)).toBe(false);
      expect(ids.has(otherTenant)).toBe(false);
    });

    it('a type scope that belongs to another institution finds nothing (404-equivalent: empty)', async () => {
      const s = sender();
      const res = await run(s, { kind: null, credentialTypeId: h.B.typeId });
      expect(res).toEqual({ enqueued: 0, alreadyQueued: 0 });
    });

    it('once the type design is archived the kind scope includes the type again', async () => {
      await h.owner.query(`UPDATE card_designs SET status = 'ARCHIVED', archived_at = now() WHERE id = $1`, [staffDesign]);
      const s = sender();
      await run(s, { kind: 'ID_CARD' });
      expect(idsOf(s).has(idStaff)).toBe(true);
    });

    it('logs ids and counts only', () => {
      const all = lines.join('\n');
      expect(all).toContain('card re-render fan-out done');
      expect(all).not.toMatch(/verification_token|holder_token_hash/);
    });
  });

  describe('card.preview', () => {
    async function addPreview(opts: { institutionId?: string; template?: Template; kind?: 'ID_CARD' | 'CERTIFICATE'; expiresInSeconds?: number; status?: 'PENDING' | 'READY' } = {}): Promise<string> {
      const id = h.uid();
      const t = opts.template ?? builtIn('id-classic');
      await h.owner.query(
        `INSERT INTO card_design_previews (id, institution_id, kind, template, status, expires_at)
         VALUES ($1,$2,$3::credential_kind,$4::jsonb,$5::card_preview_status, now() + make_interval(secs => $6))`,
        [id, opts.institutionId ?? h.A.institutionId, opts.kind ?? 'ID_CARD', JSON.stringify(t), opts.status ?? 'PENDING', opts.expiresInSeconds ?? 3600],
      );
      return id;
    }
    const status = async (id: string): Promise<string | undefined> => (await h.owner.query<{ status: string }>(`SELECT status FROM card_design_previews WHERE id = $1`, [id])).rows[0]?.status;

    it('renders sample data into the tenant-scoped output keys and marks the row READY', async () => {
      const t = builtIn('id-classic');
      t.back = { backgroundColor: 'theme.background', backgroundAssetId: null, elements: [] };
      const id = await addPreview({ template: t });
      seen.length = 0;
      expect(await runCardPreview(deps(), { institutionId: h.A.institutionId, previewId: id })).toBe('ready');
      expect(seen[0]).toMatchObject({ canvas: 'CR80_LANDSCAPE', hasBack: true, pdf: false });
      expect(seen[0]!.html).toContain('SAMPLE - NOT VALID');
      expect(seen[0]!.html).toContain('Alex Sample');
      expect(seen[0]!.html).not.toContain('Ada Lovelace'); // no real holder
      expect(await status(id)).toBe('READY');
      const keys = previewStorageKeys(h.A.institutionId, id);
      expect(keys.front.startsWith(`institutions/${h.A.institutionId}/design-previews/`)).toBe(true);
      expect(storage.objects.has(keys.front) && storage.objects.has(keys.back)).toBe(true);
      // running it again does nothing
      expect(await runCardPreview(deps(), { institutionId: h.A.institutionId, previewId: id })).toBe('skipped_done');
    });

    it('is tenant scoped: another institution cannot render this preview, and an expired preview is gone', async () => {
      const id = await addPreview();
      expect(await runCardPreview(deps(), { institutionId: h.B.institutionId, previewId: id })).toBe('skipped_missing');
      expect(await status(id)).toBe('PENDING');
      const old = await addPreview({ expiresInSeconds: -5 });
      expect(await runCardPreview(deps(), { institutionId: h.A.institutionId, previewId: old })).toBe('skipped_missing');
    });

    it('a stored template that no longer validates ends FAILED without rendering', async () => {
      const id = await addPreview({ template: { schema: 'nope' } as unknown as Template });
      seen.length = 0;
      expect(await runCardPreview(deps(), { institutionId: h.A.institutionId, previewId: id })).toBe('failed_invalid');
      expect(await status(id)).toBe('FAILED');
      expect(seen).toHaveLength(0);
    });

    it('a preview removed while it renders leaves no objects behind', async () => {
      const id = await addPreview();
      const deleting: CardRenderer = {
        render: async (req) => {
          await h.owner.query(`DELETE FROM card_design_previews WHERE id = $1`, [id]); // the sweep got there first
          return fake.render(req);
        },
      };
      expect(await runCardPreview(deps(deleting), { institutionId: h.A.institutionId, previewId: id })).toBe('skipped_missing');
      const keys = previewStorageKeys(h.A.institutionId, id);
      expect(storage.objects.has(keys.front) || storage.objects.has(keys.back)).toBe(false);
    });

    it('the sweep removes expired rows and their objects in every tenant and keeps live ones', async () => {
      const a = await addPreview({ expiresInSeconds: -60 });
      const b = await addPreview({ institutionId: h.B.institutionId, expiresInSeconds: -60 });
      const live = await addPreview({ expiresInSeconds: 600 });
      for (const [inst, id] of [[h.A.institutionId, a], [h.B.institutionId, b], [h.A.institutionId, live]] as const) {
        const k = previewStorageKeys(inst, id);
        await storage.put(k.front, solid(2, 2, [1, 1, 1]), 'image/png');
        await storage.put(k.back, solid(2, 2, [1, 1, 1]), 'image/png');
      }
      const removed = await sweepExpiredPreviews({ pool, storage, logger, assumeRole: 'igaro_worker' });
      expect(removed).toBeGreaterThanOrEqual(2);
      expect(await status(a)).toBeUndefined();
      expect(await status(b)).toBeUndefined();
      expect(await status(live)).toBe('PENDING');
      expect(storage.objects.has(previewStorageKeys(h.A.institutionId, a).front)).toBe(false);
      expect(storage.objects.has(previewStorageKeys(h.B.institutionId, b).back)).toBe(false);
      expect(storage.objects.has(previewStorageKeys(h.A.institutionId, live).front)).toBe(true);
    });
  });

  describe.skipIf(!chrome)('with headless Chrome', () => {
    const renderer = withLaunchRetry(new ChromeCardRenderer({
      executablePath: chrome ?? '/nonexistent',
      timeoutMs: TEST_CHROME_TIMEOUT_MS,
      // CI containers often lack user namespaces; only this test's own trusted documents are loaded.
      noSandbox: process.env.CHROME_NO_SANDBOX !== 'false',
    }));

    it('re-rendering a card with a published custom design keeps the QR scannable and the token unchanged', async () => {
      const assetId = h.uid();
      const outKey = `institutions/${h.A.institutionId}/design-assets/${assetId}.png`;
      const o = CANVAS_OUTPUT.CR80_LANDSCAPE;
      await storage.put(outKey, encodePng(o.width, o.height, (x, y) => [10 + (x % 50), 120, 60 + (y % 50), 255]), 'image/png');
      await h.owner.query(`INSERT INTO design_assets (id, institution_id, purpose, canvas, source_type, status, output_key, sha256) VALUES ($1,$2,'BACKGROUND','CR80_LANDSCAPE','PNG','READY',$3,repeat('b',64))`, [assetId, h.A.institutionId, outKey]);
      const t = builtIn('id-band');
      t.front.backgroundAssetId = assetId;
      t.front.elements = t.front.elements.filter((e) => e.id !== 'band'); // a background-only look
      for (const e of t.front.elements) if (e.type === 'text') e.color = '#ffffff';
      const design = await publish({ kind: 'ID_CARD', template: t });
      const credId = await addCredential({ typeId: h.A.typeId });
      const before = (await h.owner.query<{ verification_token: string; payload: unknown; data_hash: string; signature: string }>(`SELECT verification_token, payload, data_hash, signature FROM credentials WHERE id = $1`, [credId])).rows[0]!;
      expect(await runCardRender({ ...deps(renderer), bleedMm: 3 }, { institutionId: h.A.institutionId, credentialId: credId })).toBe('rendered');
      const png = storage.objects.get(cardStorageKeys(h.A.institutionId, credId).png)!.body;
      expect(decodeQrFromPng(png)).toBe(`https://verify.igaro.app/v/${before.verification_token}`);
      // the render changed pixels only: token, signed payload, hash and signature are byte-identical
      const after = (await h.owner.query(`SELECT verification_token, payload, data_hash, signature FROM credentials WHERE id = $1`, [credId])).rows[0];
      expect(after).toEqual(before);
      await h.owner.query(`UPDATE card_designs SET status = 'ARCHIVED', archived_at = now() WHERE id = $1`, [design]);
    }, 120_000);
  });
});
