// card.rerender_scope and card.preview (T-077): contracts, producers, fan-out paging and the preview flow with a fake
// pool and renderer. No browser, no database (the real-database tests are in card-design.integration.test.ts).
import { describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { BUILT_INS, cloneTemplate, SAMPLE_VERIFICATION_TOKEN } from '@igaro/card-design';
import {
  CARD_PREVIEW_QUEUE,
  CARD_RERENDER_QUEUE,
  CARD_RERENDER_QUEUE_OPTIONS,
  cardPreviewSingletonKey,
  cardRerenderSingletonKey,
  enqueueCardPreview,
  enqueueCardRerender,
  parseCardPreviewJobData,
  parseCardRerenderJobData,
  previewStorageKeys,
} from './card-design-job.js';
import { PgBossCardPreviewQueue, PgBossCardRerenderQueue } from './card-design-producer.js';
import { runCardRerender } from './card-rerender.js';
import { failCardPreview, runCardPreview, sweepExpiredPreviews } from './card-preview.js';
import { CARD_RENDER_QUEUE, cardRenderSingletonKey } from './card-render-job.js';
import { createFontLoader } from './card-fonts.js';
import { MemoryWorkerStorage } from './card-storage.js';
import { PGBOSS_QUEUES } from './pgboss-setup.js';
import { createLogger } from './logger.js';
import type { CardRenderer, RenderRequest } from './card-render.js';

const INST = '11111111-1111-4111-8111-111111111111';
const TYPE = '33333333-3333-4333-8333-333333333333';
const PREVIEW = '66666666-6666-4666-8666-666666666666';
const logs: string[] = [];
const logger = createLogger('debug', { write: (s: string) => void logs.push(s) });
const cred = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

describe('job contracts', () => {
  it('rerender: validates ids, kind and type; builds the per-scope singleton key', () => {
    expect(parseCardRerenderJobData({ institutionId: INST.toUpperCase(), kind: 'ID_CARD', credentialTypeId: TYPE, extra: 1 })).toEqual({
      institutionId: INST, kind: 'ID_CARD', credentialTypeId: TYPE,
    });
    expect(parseCardRerenderJobData({ institutionId: INST })).toEqual({ institutionId: INST, kind: null, credentialTypeId: null });
    for (const bad of [null, 'x', {}, { institutionId: 'nope' }, { institutionId: INST, kind: 'BADGE' }, { institutionId: INST, credentialTypeId: 'x' }, { institutionId: INST, kind: 1 }]) {
      expect(() => parseCardRerenderJobData(bad), JSON.stringify(bad)).toThrow();
    }
    expect(cardRerenderSingletonKey({ institutionId: INST, kind: 'CERTIFICATE', credentialTypeId: null })).toBe(`card.rerender:${INST}:CERTIFICATE:*`);
    expect(cardRerenderSingletonKey({ institutionId: INST, kind: null, credentialTypeId: null })).toBe(`card.rerender:${INST}:*:*`);
    expect(cardRerenderSingletonKey({ institutionId: INST, kind: 'ID_CARD', credentialTypeId: TYPE })).toBe(`card.rerender:${INST}:ID_CARD:${TYPE}`);
    expect(CARD_RERENDER_QUEUE_OPTIONS.policy).toBe('short');
  });

  it('preview: validates ids; keys sit under the institution', () => {
    expect(parseCardPreviewJobData({ institutionId: INST, previewId: PREVIEW, x: 1 })).toEqual({ institutionId: INST, previewId: PREVIEW });
    for (const bad of [null, {}, { institutionId: INST }, { institutionId: INST, previewId: 'x' }]) expect(() => parseCardPreviewJobData(bad)).toThrow();
    expect(previewStorageKeys(INST, PREVIEW)).toEqual({
      front: `institutions/${INST}/design-previews/${PREVIEW}.png`,
      back: `institutions/${INST}/design-previews/${PREVIEW}-back.png`,
    });
    expect(cardPreviewSingletonKey(PREVIEW)).toBe(`card.preview:${PREVIEW}`);
  });

  it('producers send ids only, with the singleton key, and report a collapsed duplicate', async () => {
    const sent: unknown[][] = [];
    const boss = { send: (n: string, d: object, o: Record<string, unknown>) => (sent.push([n, d, o]), Promise.resolve('id-1')) };
    expect(await enqueueCardRerender(boss, { institutionId: INST, kind: 'ID_CARD', credentialTypeId: null })).toBe(true);
    expect(sent[0]).toEqual([
      CARD_RERENDER_QUEUE,
      { institutionId: INST, kind: 'ID_CARD', credentialTypeId: null },
      { singletonKey: `card.rerender:${INST}:ID_CARD:*` },
    ]);
    expect(await enqueueCardPreview(boss, { institutionId: INST, previewId: PREVIEW })).toBe(true);
    expect(sent[1]).toEqual([CARD_PREVIEW_QUEUE, { institutionId: INST, previewId: PREVIEW }, { singletonKey: cardPreviewSingletonKey(PREVIEW) }]);
    expect(await enqueueCardRerender({ send: () => Promise.resolve(null) }, { institutionId: INST, kind: null, credentialTypeId: null })).toBe(false);
    // the API-facing classes behave the same and never throw for a duplicate
    await new PgBossCardRerenderQueue({ send: () => Promise.resolve(null) }).enqueue({ institutionId: INST, kind: null, credentialTypeId: null });
    await new PgBossCardPreviewQueue(boss).enqueue({ institutionId: INST, previewId: PREVIEW });
    await expect(enqueueCardRerender(boss, { institutionId: 'bad', kind: null, credentialTypeId: null })).rejects.toThrow();
  });

  it('both queues are provisioned for external-schema mode', () => {
    const names = PGBOSS_QUEUES.map((q) => q.name);
    expect(names).toContain(CARD_RERENDER_QUEUE);
    expect(names).toContain(CARD_PREVIEW_QUEUE);
  });
});

describe('card.rerender_scope fan-out', () => {
  /** A pool whose credential query pages through `all` by the keyset parameter. */
  const pagedPool = (all: string[], seen: { sql: string; params: unknown[] }[]): Pool =>
    ({
      connect: () =>
        Promise.resolve({
          query: (sql: string, params: unknown[] = []) => {
            if (/FROM credentials/.test(sql)) {
              seen.push({ sql, params });
              const after = params[3] as string;
              const limit = params[4] as number;
              return Promise.resolve({ rows: all.filter((id) => id > after).sort().slice(0, limit).map((id) => ({ id })) });
            }
            return Promise.resolve({ rows: [] });
          },
          release: () => undefined,
        }),
    }) as unknown as Pool;
  const sender = () => {
    const sent: { name: string; data: Record<string, unknown>; key: unknown }[] = [];
    const keys = new Set<string>();
    return {
      sent,
      send: (name: string, data: object, o: Record<string, unknown>) => {
        const key = String(o.singletonKey);
        sent.push({ name, data: data as Record<string, unknown>, key });
        if (keys.has(key)) return Promise.resolve(null); // an identical job is already queued
        keys.add(key);
        return Promise.resolve('job');
      },
    };
  };

  it('enqueues one card.render per credential with the per-credential singleton key, paging through the scope', async () => {
    const all = Array.from({ length: 7 }, (_, i) => cred(i + 1));
    const seen: { sql: string; params: unknown[] }[] = [];
    const s = sender();
    const res = await runCardRerender({ pool: pagedPool(all, seen), sender: s, logger, pageSize: 3 }, { institutionId: INST, kind: 'ID_CARD', credentialTypeId: null });
    expect(res).toEqual({ enqueued: 7, alreadyQueued: 0 });
    expect(seen).toHaveLength(3); // 3 + 3 + 1
    expect(s.sent.map((x) => x.data.credentialId)).toEqual(all);
    for (const x of s.sent) {
      expect(x.name).toBe(CARD_RENDER_QUEUE);
      expect(x.key).toBe(cardRenderSingletonKey(x.data.credentialId as string));
      expect(Object.keys(x.data).sort()).toEqual(['credentialId', 'institutionId']); // ids only
    }
    // the scope reaches the query: tenant, kind, type
    expect(seen[0]!.params.slice(0, 3)).toEqual([INST, 'ID_CARD', null]);
    // only ACTIVE, unexpired credentials; a kind-wide scope skips types with their own published design
    expect(seen[0]!.sql).toContain("c.status = 'ACTIVE'");
    expect(seen[0]!.sql).toContain('c.expires_at IS NULL OR c.expires_at > now()');
    expect(seen[0]!.sql).toMatch(/NOT EXISTS \(\s*SELECT 1 FROM card_designs d/);
  });

  it('running it again collapses onto the queued jobs (nothing is queued twice)', async () => {
    const all = [cred(1), cred(2)];
    const s = sender();
    const deps = { pool: pagedPool(all, []), sender: s, logger };
    await runCardRerender(deps, { institutionId: INST, kind: null, credentialTypeId: null });
    const again = await runCardRerender(deps, { institutionId: INST, kind: null, credentialTypeId: null });
    expect(again).toEqual({ enqueued: 0, alreadyQueued: 2 });
  });

  it('an exact page boundary and an empty scope both terminate', async () => {
    const s = sender();
    const seen: { sql: string; params: unknown[] }[] = [];
    expect(await runCardRerender({ pool: pagedPool([cred(1), cred(2)], seen), sender: s, logger, pageSize: 2 }, { institutionId: INST, kind: null, credentialTypeId: TYPE })).toEqual({ enqueued: 2, alreadyQueued: 0 });
    expect(seen).toHaveLength(2);
    expect(seen[0]!.params.slice(0, 3)).toEqual([INST, null, TYPE]);
    expect(await runCardRerender({ pool: pagedPool([], []), sender: s, logger }, { institutionId: INST, kind: null, credentialTypeId: null })).toEqual({ enqueued: 0, alreadyQueued: 0 });
  });

  it('a failing enqueue stops the fan-out so the job retries (and the singleton keys make the retry safe)', async () => {
    let n = 0;
    const boss = { send: () => (++n === 3 ? Promise.reject(new Error('queue down')) : Promise.resolve('ok')) };
    await expect(runCardRerender({ pool: pagedPool([cred(1), cred(2), cred(3), cred(4)], []), sender: boss, logger }, { institutionId: INST, kind: null, credentialTypeId: null })).rejects.toThrow('queue down');
  });

  it('rejects a malformed job and never logs a token (ids only)', async () => {
    await expect(runCardRerender({ pool: pagedPool([], []), sender: sender(), logger }, { institutionId: 'nope' })).rejects.toThrow();
    expect(logs.join('\n')).not.toMatch(/verification_token|holder_token/);
  });
});

describe('card.preview', () => {
  const png = Buffer.from('PNGDATA');
  const render = (seen: RenderRequest[]): CardRenderer => ({
    render: (req) => (seen.push(req), Promise.resolve({ png, backPng: req.hasBack ? Buffer.from('BACK') : null, pdf: null, blockedRequests: 0, fit: { shrunk: 0, truncated: 0 } })),
  });
  const fonts = createFontLoader({ dir: '/nonexistent-card-fonts' });
  const previewRow = (over: Record<string, unknown> = {}) => ({
    status: 'PENDING', kind: 'ID_CARD', credential_type_id: null, template: BUILT_INS[0]!.template,
    inst_name: 'Uni', card_title: null, logo_key: null, logo_dark_key: null, primary_color: '#1d4ed8', secondary_color: '#0f172a',
    accent_color: '#1d4ed8', text_color: '#111111', background_color: '#ffffff', heading_font: 'noto-sans', body_font: 'noto-sans',
    type_name: null, attribute_schema: null, ...over,
  });
  const pool = (row: Record<string, unknown> | undefined, queries: string[] = []): Pool =>
    ({
      connect: () =>
        Promise.resolve({
          query: (sql: string, params: unknown[] = []) => {
            queries.push(`${sql.split('\n')[0]}|${JSON.stringify(params)}`);
            if (/FROM card_design_previews p/.test(sql)) return Promise.resolve({ rows: row ? [row] : [] });
            if (/^SELECT 1 FROM card_design_previews/.test(sql)) return Promise.resolve({ rows: [{ '?column?': 1 }], rowCount: 1 }); // still there after the render
            return Promise.resolve({ rows: [] });
          },
          release: () => undefined,
        }),
    }) as unknown as Pool;
  const deps = (p: Pool, storage: MemoryWorkerStorage, seen: RenderRequest[]) => ({ pool: p, storage, renderer: render(seen), verifyBaseUrl: 'https://verify.igaro.app', fonts, logger });

  it('renders SAMPLE data with the watermark and a NOT_FOUND QR, stores the PNG(s) and marks the preview READY', async () => {
    const t = cloneTemplate(BUILT_INS[0]!.template);
    t.back = { backgroundColor: 'theme.background', backgroundAssetId: null, elements: [] };
    const storage = new MemoryWorkerStorage();
    const seen: RenderRequest[] = [];
    const queries: string[] = [];
    const out = await runCardPreview(deps(pool(previewRow({ template: t }), queries), storage, seen), { institutionId: INST, previewId: PREVIEW });
    expect(out).toBe('ready');
    expect(seen[0]).toMatchObject({ canvas: 'CR80_LANDSCAPE', hasBack: true, pdf: false, bleedMm: 0 });
    const html = seen[0]!.html;
    expect(html).toContain('SAMPLE - NOT VALID');
    expect(html).toContain('Alex Sample');
    expect(html).toContain('SAMPLE-0000');
    expect(html.match(/class="wm"/g)).toHaveLength(2);
    expect(html).toContain('class="pi ph"'); // placeholder silhouette, never a real photo
    expect(html).not.toContain('<img class="pi"');
    expect(html).toContain('verify.igaro.app'); // the notice
    const keys = previewStorageKeys(INST, PREVIEW);
    expect(storage.objects.get(keys.front)).toMatchObject({ contentType: 'image/png' });
    expect(storage.objects.get(keys.back)).toBeDefined();
    expect(queries.some((q) => q.startsWith('UPDATE card_design_previews') && q.includes('"READY"'))).toBe(true);
    // the sample verification token is the NOT_FOUND one
    expect(SAMPLE_VERIFICATION_TOKEN).toBe('AAAAAAAAAAAAAAAAAAAAAA');
  });

  it('uses sample attribute values of the type definition and for attribute elements', async () => {
    const t = cloneTemplate(BUILT_INS.find((b) => b.id === 'cert-classic')!.template);
    const seen: RenderRequest[] = [];
    await runCardPreview(
      deps(pool(previewRow({ kind: 'CERTIFICATE', template: t, credential_type_id: TYPE, type_name: 'Diploma', attribute_schema: [{ key: 'program', label: 'Programme', type: 'string' }, { key: 'awarded', label: 'Awarded', type: 'date' }] })), new MemoryWorkerStorage(), seen),
      { institutionId: INST, previewId: PREVIEW },
    );
    expect(seen[0]!.html).toContain('Programme: Sample Programme');
    expect(seen[0]!.html).toContain('Awarded: 2026-01-15');
    expect(seen[0]!.html).toContain('>Diploma<');
  });

  it('skips a missing, expired or finished preview and fails a template that no longer validates', async () => {
    const seen: RenderRequest[] = [];
    const storage = new MemoryWorkerStorage();
    expect(await runCardPreview(deps(pool(undefined), storage, seen), { institutionId: INST, previewId: PREVIEW })).toBe('skipped_missing');
    expect(await runCardPreview(deps(pool(previewRow({ status: 'READY' })), storage, seen), { institutionId: INST, previewId: PREVIEW })).toBe('skipped_done');
    const queries: string[] = [];
    expect(await runCardPreview(deps(pool(previewRow({ template: { schema: 'nope' } }), queries), storage, seen), { institutionId: INST, previewId: PREVIEW })).toBe('failed_invalid');
    expect(queries.some((q) => q.startsWith('UPDATE card_design_previews') && q.includes('"FAILED"'))).toBe(true);
    expect(seen).toHaveLength(0);
    expect(storage.objects.size).toBe(0);
  });

  it('failCardPreview ends a preview whose last attempt failed', async () => {
    const queries: string[] = [];
    await failCardPreview({ pool: pool(undefined, queries) }, { institutionId: INST, previewId: PREVIEW });
    expect(queries.some((q) => q.startsWith('UPDATE card_design_previews') && q.includes('"FAILED"') && q.includes(PREVIEW))).toBe(true);
  });

  it('sweep removes the objects and then the rows of expired previews, tenant by tenant', async () => {
    const storage = new MemoryWorkerStorage();
    const keys = previewStorageKeys(INST, PREVIEW);
    await storage.put(keys.front, png, 'image/png');
    await storage.put(keys.back, png, 'image/png');
    const deleted: string[] = [];
    const p = {
      connect: () =>
        Promise.resolve({
          query: (sql: string, params: unknown[] = []) => {
            if (/SELECT id, institution_id FROM card_design_previews/.test(sql)) return Promise.resolve({ rows: [{ id: PREVIEW, institution_id: INST }] });
            if (/^DELETE FROM card_design_previews/.test(sql)) return (deleted.push(JSON.stringify(params)), Promise.resolve({ rows: [], rowCount: 1 }));
            return Promise.resolve({ rows: [] });
          },
          release: () => undefined,
        }),
    } as unknown as Pool;
    expect(await sweepExpiredPreviews({ pool: p, storage, logger })).toBe(1);
    expect(storage.objects.size).toBe(0);
    expect(deleted).toEqual([JSON.stringify([PREVIEW, INST])]);
  });
});
