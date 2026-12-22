// institution.export builder (T-123, ADR 0075 D2, ADR 0080) with a fake API: allow-lists, erased holders, photo checks,
// snapshot prefix rules, size cap, status files, retention purge. The end-to-end test against Postgres is in apps/api.
import { createHash } from 'node:crypto';
import { crc32, inflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import type { Logger } from 'pino';
import { MemoryWorkerStorage } from './card-storage.js';
import {
  buildInstitutionExport,
  EXPORT_MAX_BYTES,
  ExportApiError,
  failInstitutionExport,
  purgeExpiredExports,
  runInstitutionExport,
  type ExportPageResponse,
  type ExportSection,
  type ExportStartResponse,
  type InstitutionExportApi,
  type InstitutionExportDeps,
} from './institution-export.js';
import { enqueueInstitutionExport, exportStorageKeys, InvalidInstitutionExportJobError, parseInstitutionExportJobData } from './institution-export-job.js';
import { writeZip } from './zip-writer.js';

const INST = '11111111-1111-4111-8111-111111111111';
const EXP = '55555555-5555-4555-8555-555555555555';
const H1 = '0a000000-0000-4000-8000-000000000001';
const H2 = '0a000000-0000-4000-8000-000000000002';
const PHOTO = Buffer.from('not-really-a-png-but-bytes');
const PHOTO_SHA = createHash('sha256').update(PHOTO).digest('hex');
const job = { institutionId: INST, exportId: EXP };
const logger = { info: () => undefined, warn: () => undefined, error: () => undefined } as unknown as Logger;

function unzip(buf: Buffer): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  const eocd = buf.length - 22;
  const total = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  for (let i = 0; i < total; i += 1) {
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const csize = buf.readUInt32LE(p + 20);
    const nlen = buf.readUInt16LE(p + 28);
    const off = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nlen).toString('utf8');
    const start = off + 30 + buf.readUInt16LE(off + 26) + buf.readUInt16LE(off + 28);
    const body = buf.subarray(start, start + csize);
    const data = method === 8 ? inflateRawSync(body) : Buffer.from(body);
    expect(crc32(data)).toBe(crc);
    out.set(name, data);
    p += 46 + nlen + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
  }
  return out;
}

const photoKey = (holder: string) => `institutions/${INST}/holders/${holder}/photo/${PHOTO_SHA}.png`;

interface Fake {
  api: InstitutionExportApi;
  rows: Partial<Record<ExportSection, Record<string, unknown>[]>>;
  start: ExportStartResponse;
  pages: number;
}
function fake(over: Partial<Fake['rows']> = {}, start?: Partial<ExportStartResponse>, pageSize = 2): Fake {
  const f = {
    pages: 0,
    start: { institution: { id: INST, slug: 'inst-a', name: 'Inst A' }, finalSnapshot: null, ...start },
    rows: {
      holders: [
        { id: H1, fullName: 'Live Person', externalId: 'E1', email: 'live@example.test', group: 'G', photoKey: photoKey(H1), photoSha256: PHOTO_SHA, archivedAt: null, erasedAt: null, verificationToken: 'LEAK-1' },
        // the API says erased: even if a field slipped through, the file must carry null
        { id: H2, fullName: 'Should Not Appear', externalId: 'E2', email: 'x@example.test', group: 'G', photoKey: photoKey(H2), photoSha256: PHOTO_SHA, archivedAt: null, erasedAt: '2026-12-01T00:00:00.000Z' },
      ],
      credentials: [
        {
          id: 'c1', credentialNumber: '2026-000001', typeCode: 'T', status: 'ACTIVE', statusSince: null, issuedAt: null, expiresAt: null, supersededBy: null,
          verificationToken: 'LEAK-2', holderTokenHash: 'LEAK-3', encryptedPrivateKey: 'LEAK-4',
          credentialJson: { payload: { a: 1 }, dataHash: 'h', signature: 's', kid: 'k', publicKeysUrl: '/i/inst-a/keys.json', erased: false, verificationToken: 'LEAK-5' },
        },
      ],
      credentialEvents: [{ id: 'e1', credentialNumber: '2026-000001', type: 'ISSUED', payload: {}, createdAt: 't', ip: 'LEAK-6' }],
      auditLog: [{ seq: '1', actorId: null, action: 'x', targetType: null, targetId: null, metadata: {}, createdAt: 't', prevHash: 'p', entryHash: 'e', ip: 'LEAK-7' }],
      auditHeads: [],
      credentialTypes: [],
      keys: [{ kid: 'k', alg: 'Ed25519', publicKey: 'p', status: 'ACTIVE', createdAt: 't', retiredAt: null, encryptedPrivateKey: 'LEAK-8' }],
      ...over,
    },
  } as Fake; // `api` is assigned right below
  f.api = {
    start: () => Promise.resolve(f.start),
    page: (_j, section, after, limit): Promise<ExportPageResponse> => {
      f.pages += 1;
      const all = f.rows[section] ?? [];
      const i = after === null ? 0 : Number(after);
      const size = Math.min(limit, pageSize);
      const rows = all.slice(i, i + size);
      return Promise.resolve({ rows, next: i + size < all.length ? String(i + size) : null });
    },
  };
  return f;
}
const deps = (f: Fake, storage = new MemoryWorkerStorage(), extra: Partial<InstitutionExportDeps> = {}): InstitutionExportDeps => ({ api: f.api, storage, logger, ...extra });

describe('institution export job contract', () => {
  it('accepts exactly two UUIDs and nothing else survives', () => {
    expect(parseInstitutionExportJobData({ ...job, extra: 'x' })).toEqual(job);
    for (const bad of [null, 'x', {}, { institutionId: INST }, { institutionId: 'nope', exportId: EXP }]) {
      expect(() => parseInstitutionExportJobData(bad)).toThrow(InvalidInstitutionExportJobError);
    }
  });
  it('enqueues ids only with a singleton key and treats a declined duplicate as not queued', async () => {
    const sent: { name: string; data: unknown; options: Record<string, unknown> }[] = [];
    const boss = { send: (name: string, data: object, options: Record<string, unknown>) => { sent.push({ name, data, options }); return Promise.resolve(sent.length === 1 ? 'id' : null); } };
    expect(await enqueueInstitutionExport(boss, job)).toBe(true);
    expect(await enqueueInstitutionExport(boss, job)).toBe(false);
    expect(sent[0]).toEqual({ name: 'institution.export', data: job, options: { singletonKey: `institution.export:${EXP}` } });
  });
});

describe('zip writer', () => {
  it('round-trips deflated and stored entries with correct CRCs', () => {
    const z = unzip(writeZip([{ path: 'a/b.txt', data: Buffer.from('hello hello hello') }, { path: 'p.png', data: PHOTO, store: true }], new Date('2026-12-21T10:00:00Z')));
    expect(z.get('a/b.txt')!.toString()).toBe('hello hello hello');
    expect(z.get('p.png')!.equals(PHOTO)).toBe(true);
  });
});

describe('buildInstitutionExport', () => {
  it('pages through every section, strips fields outside the allow-lists, nulls erased holders, and checks photo hashes', async () => {
    const f = fake({}, undefined, 1); // one row per page
    const storage = new MemoryWorkerStorage();
    await storage.put(photoKey(H1), PHOTO, 'image/png');
    await storage.put(photoKey(H2), PHOTO, 'image/png');
    const built = await buildInstitutionExport(deps(f, storage), job, new Date('2026-12-21T10:00:00Z'));
    expect(built.fileName).toBe('igaro-export-inst-a-20261221T100000Z.zip');
    const z = unzip(built.zip);
    expect([...z.keys()].sort()).toEqual(
      ['manifest.json', 'holders.jsonl', `photos/${H1}.png`, 'credentials.jsonl', 'credential-events.jsonl', 'audit-log.jsonl', 'audit-heads.jsonl', 'credential-types.json', 'keys.json'].sort(),
    );
    const all = [...z.entries()].filter(([n]) => !n.startsWith('photos/')).map(([, d]) => d.toString('utf8')).join('\n');
    for (let i = 1; i <= 8; i += 1) expect(all).not.toContain(`LEAK-${i}`);
    expect(all).not.toContain('Should Not Appear');
    expect(all).not.toContain('photoKey');
    const holders = z.get('holders.jsonl')!.toString().trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(holders[0]).toMatchObject({ id: H1, fullName: 'Live Person', photo: `photos/${H1}.png` });
    expect(holders[1]).toMatchObject({ id: H2, fullName: null, externalId: null, email: null, group: null, photo: null });
    expect(built.counts).toMatchObject({ holders: 2, photos: 1, photosMissing: 0 });
    expect(f.pages).toBe(8); // holders take two pages, every other section one
  });

  it('drops a photo whose bytes do not match the recorded SHA-256 or whose key is outside the holder prefix', async () => {
    const f = fake();
    f.rows.holders![0]!.photoKey = `institutions/${INST}/holders/${H2}/photo/${PHOTO_SHA}.png`; // another holder's prefix
    const storage = new MemoryWorkerStorage();
    await storage.put(photoKey(H1), Buffer.from('tampered'), 'image/png');
    const built = await buildInstitutionExport(deps(f, storage), job, new Date());
    expect(built.counts).toMatchObject({ photos: 0, photosMissing: 1 });
    expect([...unzip(built.zip).keys()].some((k) => k.startsWith('photos/'))).toBe(false);
    f.rows.holders![0]!.photoKey = photoKey(H1);
    const again = await buildInstitutionExport(deps(f, storage), job, new Date());
    expect(again.counts).toMatchObject({ photos: 0, photosMissing: 1 }); // present but wrong bytes
  });

  const base = 'igaro-status-inst-a-20261201T102030Z';
  it('exports only the named FINAL snapshot files and refuses a prefix outside the institution or a mismatching file', async () => {
    const body = Buffer.from('{"snapshot":1}');
    const sha = createHash('sha256').update(body).digest('hex');
    const prefix = `continuity/${INST}/s1/${sha}/`;
    const storage = new MemoryWorkerStorage();
    await storage.put(`${prefix}${base}.json`, body, 'application/json');
    await storage.put(`${prefix}${base}.sig.json`, Buffer.from('{}'), 'application/json');
    await storage.put(`${prefix}notes.txt`, Buffer.from('ignored'), 'text/plain');
    // a DRILL list sits next to it under another snapshot id: never listed because the API names the FINAL prefix only
    await storage.put(`continuity/${INST}/s2/${sha}/${base}.json`, Buffer.from('DRILL'), 'application/json');
    const ok = fake({}, { finalSnapshot: { prefix, snapshotSha256: sha, asOf: '2026-12-01T10:20:30.000Z' } });
    const z = unzip((await buildInstitutionExport(deps(ok, storage), job, new Date())).zip);
    expect([...z.keys()].filter((k) => k.startsWith('final-snapshot/')).sort()).toEqual([`final-snapshot/${base}.json`, `final-snapshot/${base}.sig.json`]);
    expect([...z.values()].some((d) => d.toString() === 'DRILL')).toBe(false);

    for (const bad of [
      { prefix: `continuity/22222222-2222-4222-8222-222222222222/s1/${sha}/`, snapshotSha256: sha, asOf: 'x' },
      { prefix: `continuity/${INST}/../x/`, snapshotSha256: sha, asOf: 'x' },
      { prefix, snapshotSha256: 'f'.repeat(64), asOf: 'x' },
    ]) {
      const f = fake({}, { finalSnapshot: bad });
      await expect(buildInstitutionExport(deps(f, storage), job, new Date())).rejects.toMatchObject({ code: 'EXPORT_INVALID_DATA' });
    }
  });

  it('the memory cap is 256 MiB and rows read count against it before any file is built (ADR 0081)', async () => {
    expect(EXPORT_MAX_BYTES).toBe(256 * 1024 * 1024);
    // Rows alone larger than the cap are refused at the read, as a permanent refusal (no retry), before any file is built.
    const f = fake({ auditLog: [{ seq: '1', actorId: null, action: 'x'.repeat(5000), targetType: null, targetId: null, metadata: {}, createdAt: 't', prevHash: 'p', entryHash: 'e' }] });
    const storage = new MemoryWorkerStorage();
    await expect(buildInstitutionExport(deps(f, storage, { maxBytes: 3000 }), job, new Date())).rejects.toMatchObject({ code: 'EXPORT_TOO_LARGE' });
  });

  it('refuses an export above the size cap', async () => {
    await expect(buildInstitutionExport(deps(fake(), new MemoryWorkerStorage(), { maxBytes: 50 }), job, new Date())).rejects.toMatchObject({ code: 'EXPORT_TOO_LARGE' });
  });

  it('refuses an API that answers for another institution', async () => {
    const f = fake({}, { institution: { id: '22222222-2222-4222-8222-222222222222', slug: 'other', name: 'Other' } });
    await expect(buildInstitutionExport(deps(f), job, new Date())).rejects.toMatchObject({ code: 'EXPORT_INVALID_DATA' });
  });
});

describe('runInstitutionExport', () => {
  const keys = exportStorageKeys(INST, EXP);

  it('writes the ZIP first and the READY status last, with an expiry and no URL or key', async () => {
    const f = fake();
    const storage = new MemoryWorkerStorage();
    const order: string[] = [];
    const put = storage.put.bind(storage);
    storage.put = (k: string, b: Buffer, ct: string) => { order.push(k); return put(k, b, ct); };
    expect(await runInstitutionExport(deps(f, storage, { now: () => new Date('2026-12-21T10:00:00Z') }), job)).toBe('ready');
    expect(order.filter((k) => k.startsWith('exports/'))).toEqual([keys.zip, keys.status]);
    const st = JSON.parse(storage.objects.get(keys.status)!.body.toString());
    expect(st).toMatchObject({ state: 'READY', generatedAt: '2026-12-21T10:00:00.000Z', expiresAt: '2026-12-28T10:00:00.000Z' });
    expect(st.sha256).toBe(createHash('sha256').update(storage.objects.get(keys.zip)!.body).digest('hex'));
    expect(JSON.stringify(st)).not.toMatch(/https?:|secret|token/i);
  });

  it('records a permanent refusal as FAILED without retrying, but lets a transient failure throw for pg-boss to retry', async () => {
    const f404 = fake();
    f404.api = { start: () => Promise.reject(new ExportApiError(404)), page: () => Promise.reject(new ExportApiError(404)) };
    const s1 = new MemoryWorkerStorage();
    expect(await runInstitutionExport(deps(f404, s1), job)).toBe('refused');
    expect(JSON.parse(s1.objects.get(keys.status)!.body.toString())).toMatchObject({ state: 'FAILED', code: 'EXPORT_NOT_FOUND' });

    const f503 = fake();
    f503.api = { start: () => Promise.reject(new ExportApiError(503)), page: () => Promise.reject(new ExportApiError(503)) };
    const s2 = new MemoryWorkerStorage();
    await expect(runInstitutionExport(deps(f503, s2), job)).rejects.toBeInstanceOf(ExportApiError);
    expect(s2.objects.has(keys.status)).toBe(false);
    await failInstitutionExport(deps(f503, s2), job); // the last attempt
    expect(JSON.parse(s2.objects.get(keys.status)!.body.toString())).toMatchObject({ state: 'FAILED', code: 'EXPORT_FAILED' });
  });

  it('purges only this institution\'s expired exports', async () => {
    const storage = new MemoryWorkerStorage();
    const old = exportStorageKeys(INST, '66666666-6666-4666-8666-666666666666');
    const fresh = exportStorageKeys(INST, '77777777-7777-4777-8777-777777777777');
    const foreign = exportStorageKeys('22222222-2222-4222-8222-222222222222', '88888888-8888-4888-8888-888888888888');
    for (const [k, exp] of [[old, '2026-12-01T00:00:00.000Z'], [fresh, '2027-01-01T00:00:00.000Z'], [foreign, '2026-12-01T00:00:00.000Z']] as const) {
      await storage.put(k.zip, Buffer.from('zip'), 'application/zip');
      await storage.put(k.status, Buffer.from(JSON.stringify({ state: 'READY', expiresAt: exp })), 'application/json');
    }
    const n = await purgeExpiredExports(deps(fake(), storage, { now: () => new Date('2026-12-21T00:00:00Z') }), INST);
    expect(n).toBe(1);
    expect(storage.objects.has(old.zip)).toBe(false);
    expect(storage.objects.has(old.status)).toBe(false);
    expect(storage.objects.has(fresh.zip)).toBe(true);
    expect(storage.objects.has(foreign.zip)).toBe(true);
  });
});
