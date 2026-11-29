// Unit tests for card.render (T-039): template escaping, QR content, photo hash binding, job contract,
// handler flow with a fake pool and renderer. No browser, no database.
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { createLogger } from './logger.js';
import { pdfPages } from './test-pdf.js';
import { fitPdfMediaBox } from './pdf-box.js';
import {
  CARD_CSP,
  CARD_SIZE,
  MIN_QR_MM,
  PRINT_TRIM_MM,
  QR_PX,
  printSpec,
  qrPrintedMm,
  assertVerifyUrl,
  esc,
  qrMatrix,
  qrSvg,
  renderCardHtml,
  safeColor,
  sniffImage,
  type CardModel,
} from './card-template.js';
import {
  attributeLabelMap,
  CardRenderNotFoundError,
  photoIfHashMatches,
  readSignedView,
  runCardRender,
  type CardRenderer,
} from './card-render.js';
import {
  CARD_RENDER_QUEUE,
  cardRenderSingletonKey,
  cardStorageKeys,
  enqueueCardRender,
  parseCardRenderJobData,
} from './card-render-job.js';
import { MemoryWorkerStorage } from './card-storage.js';
import { isAbsoluteChromePath, loadWorkerConfig, parseBleedMm } from './config.js';

const TOKEN = 'AbCdEfGhIjKlMnOpQrStUv';
const URL_OK = `https://verify.igaro.app/v/${TOKEN}`;
const INST = '11111111-1111-4111-8111-111111111111';
const CRED = '22222222-2222-4222-8222-222222222222';
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('rest-of-image')]);
const sha = (b: Buffer): string => createHash('sha256').update(b).digest('hex');

const model = (over: Partial<CardModel> = {}): CardModel => ({
  kind: 'ID_CARD',
  institutionName: 'Example University',
  cardTitle: 'Student ID',
  primaryColor: '#1d4ed8',
  secondaryColor: '#0f172a',
  logo: null,
  photo: null,
  holderName: 'Ada Lovelace',
  idNumber: 'S-1001',
  credentialTypeName: 'Student ID',
  credentialNumber: 'IG-2026-000001',
  issuedAt: '2026-11-26T10:00:00.000Z',
  expiresAt: null,
  attributes: { Programme: 'Mathematics' },
  verifyUrl: URL_OK,
  ...over,
});

describe('template escaping', () => {
  it('escapes every dynamic text field', () => {
    const evil = `<script>alert(1)</script><img src=x onerror=alert(2)>"'&\``;
    const html = renderCardHtml(
      model({
        institutionName: evil,
        cardTitle: evil,
        holderName: evil,
        idNumber: evil,
        credentialTypeName: evil,
        credentialNumber: evil,
        attributes: { [evil]: evil },
      }),
    );
    expect(html).not.toContain('<script');
    expect(html).not.toMatch(/<img[^>]*onerror/i);
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    // the only <img> tags are ours (none here: no logo and no photo)
    expect(html).not.toMatch(/<img\b/);
    expect(html).toContain(`content="${CARD_CSP}"`);
  });

  it('strips bidi and control characters', () => {
    expect(esc('A‮B​C\u0000D')).toBe('ABCD');
  });

  it('colours: only #rgb or #rrggbb survive, anything else falls back', () => {
    expect(safeColor('#ABC', '#000000')).toBe('#aabbcc');
    expect(safeColor('#12ab34', '#000000')).toBe('#12ab34');
    for (const bad of ['red', 'url(http://x)', '#12345', '#1234567', 'expression(1)', '#fff;}</style><script>', '']) {
      expect(safeColor(bad, '#111111')).toBe('#111111');
    }
    const html = renderCardHtml(model({ primaryColor: 'red;}</style><script>x</script>', secondaryColor: 'url(http://evil/)' }));
    expect(html).not.toContain('evil');
    expect(html).not.toContain('<script');
  });

  it('images become data: URLs with a sniffed type, never the stored name or type', () => {
    const html = renderCardHtml(model({ photo: { mime: 'image/png', bytes: PNG }, logo: { mime: 'image/png', bytes: PNG } }));
    const srcs = [...html.matchAll(/src="([^"]*)"/g)].map((m) => m[1]);
    expect(srcs).toHaveLength(2);
    for (const s of srcs) expect(s).toMatch(/^data:image\/png;base64,[A-Za-z0-9+/=]+$/);
    expect(sniffImage(Buffer.from('<svg onload=alert(1)>'))).toBeNull();
    expect(sniffImage(Buffer.from('GIF89a'))).toBeNull();
  });

  it('shows the fixed verification text and the host of the verify URL', () => {
    expect(renderCardHtml(model())).toContain('Verify only at verify.igaro.app');
    expect(renderCardHtml(model({ kind: 'CERTIFICATE' }))).toContain('Verify only at verify.igaro.app');
  });
});

describe('card and certificate design (T-068)', () => {
  const cert = (over: Partial<CardModel> = {}): string =>
    renderCardHtml(
      model({
        kind: 'CERTIFICATE',
        institutionName: 'Example <University>',
        credentialTypeName: 'Degree',
        issuedAt: '2026-06-30T00:00:00Z',
        attributes: { program: 'BSc Computing', faculty: 'Science' },
        attributeLabels: { program: 'Programme', faculty: 'Faculty' },
        ...over,
      }),
    );
  it('certificate has title, large holder name, programme, award date and the signature line', () => {
    const html = cert();
    expect(html).toContain('class="name big">Ada Lovelace<');
    expect(html).toContain('class="award">Degree<');
    expect(html).toContain('class="programme">BSc Computing<');
    expect(html).toContain('Awarded on 2026-06-30');
    expect(html).toContain('Signed digitally by Example &lt;University&gt;');
    expect(html).toContain('class="head cert"');
    // programme is not repeated in the detail list
    expect(html).not.toContain('>Programme<');
    expect(html).toContain('>Faculty<');
  });
  it('omits programme and award date lines when the data is absent', () => {
    const html = cert({ attributes: {}, issuedAt: null });
    expect(html).not.toContain('class="programme"');
    expect(html).not.toContain('Awarded on');
    expect(html).toContain('Signed digitally by');
  });
  it('photo frame keeps a fixed 4:5 aspect ratio; the ID card has no signature line', () => {
    expect(renderCardHtml(model())).toMatch(/\.photo \{[^}]*aspect-ratio: 4 \/ 5;[^}]*object-fit: cover/);
    expect(renderCardHtml(model())).not.toContain('Signed digitally by');
    expect(renderCardHtml(model())).not.toContain('class="head cert"');
  });
});

describe('attribute labels on the card', () => {
  it('shows labels instead of keys, falls back to the key, and escapes labels', () => {
    const html = renderCardHtml(
      model({ attributes: { yearOfStudy: '2', faculty: 'Science' }, attributeLabels: { yearOfStudy: 'Year of study', faculty: '<b>Faculty</b>' } }),
    );
    expect(html).toContain('>Year of study<');
    expect(html).not.toContain('>yearOfStudy<');
    expect(html).toContain('&lt;b&gt;Faculty&lt;/b&gt;');
    expect(renderCardHtml(model({ attributes: { program: 'x' }, attributeLabels: {} }))).toContain('>program<');
  });
  it('builds the label map from the type schema, ignoring malformed entries', () => {
    expect(attributeLabelMap([{ key: 'a', label: 'A' }, { key: 'b', label: '  ' }, null, { key: 5, label: 'x' }])).toEqual({ a: 'A' });
    expect(attributeLabelMap(null)).toEqual({});
  });
});

describe('QR content', () => {
  it('encodes only the public /v/<token> URL', () => {
    // Changing every holder and credential field must not change a single module.
    const a = qrMatrix(URL_OK);
    const html1 = renderCardHtml(model());
    const html2 = renderCardHtml(model({ holderName: 'Someone Else', credentialNumber: 'X', idNumber: 'Y', attributes: {} }));
    const path = (h: string): string => /<path d="([^"]*)"/.exec(h)![1]!;
    expect(path(html1)).toBe(path(html2));
    expect(html1).toContain(qrSvg(URL_OK));
    // and a different token does change it
    expect(path(renderCardHtml(model({ verifyUrl: `https://verify.igaro.app/v/${TOKEN.replace('A', 'B')}` })))).not.toBe(path(html1));
    expect(a.length).toBeGreaterThan(20);
  });

  it('refuses anything that is not exactly /v/<token>', () => {
    for (const bad of [
      `https://verify.igaro.app/v/${TOKEN}?name=Ada`,
      `https://verify.igaro.app/v/${TOKEN}#x`,
      `https://verify.igaro.app/h/${TOKEN}`,
      `https://verify.igaro.app/v/short`,
      `https://u:p@verify.igaro.app/v/${TOKEN}`,
      `javascript:alert(1)`,
      `ftp://verify.igaro.app/v/${TOKEN}`,
      `https://verify.igaro.app/v/${TOKEN}/extra`,
      'not a url',
    ]) {
      expect(() => assertVerifyUrl(bad), bad).toThrow();
      expect(() => qrSvg(bad), bad).toThrow();
    }
    expect(() => assertVerifyUrl(URL_OK)).not.toThrow();
  });
});

describe('print geometry (T-067)', () => {
  it('ID_CARD is CR80 landscape and CERTIFICATE is A4 landscape, in mm', () => {
    expect(printSpec('ID_CARD')).toMatchObject({ widthMm: 85.6, heightMm: 54, bleedMm: 0, bleedPx: 0 });
    expect(printSpec('CERTIFICATE')).toMatchObject({ widthMm: 297, heightMm: 210, bleedMm: 0 });
    for (const k of ['ID_CARD', 'CERTIFICATE'] as const) expect(printSpec(k).widthMm).toBeGreaterThan(printSpec(k).heightMm);
  });

  it('the scale maps the px layout exactly onto the trim size (no clipping, no second page)', () => {
    for (const k of ['ID_CARD', 'CERTIFICATE'] as const) {
      const s = printSpec(k);
      expect((CARD_SIZE[k].width * 25.4 * s.scale) / 96).toBeCloseTo(PRINT_TRIM_MM[k].width, 6);
      expect((CARD_SIZE[k].height * 25.4 * s.scale) / 96).toBeLessThanOrEqual(PRINT_TRIM_MM[k].height + 0.2);
    }
  });

  it('bleed adds to every side of the ID card page only, and is capped', () => {
    expect(printSpec('ID_CARD', 3)).toMatchObject({ widthMm: 91.6, heightMm: 60, bleedMm: 3 });
    expect(printSpec('ID_CARD', 3).bleedPx).toBeCloseTo(30, 6); // 1 design px = 0.1 mm on the card
    expect(printSpec('CERTIFICATE', 3)).toMatchObject({ widthMm: 297, heightMm: 210, bleedMm: 0 });
    expect(printSpec('ID_CARD', 99).bleedMm).toBe(5);
    for (const bad of [-1, NaN, Infinity, undefined]) expect(printSpec('ID_CARD', bad).bleedMm).toBe(0);
  });

  it('the printed QR box (symbol plus quiet zone) is at least 20 mm on both kinds', () => {
    for (const k of ['ID_CARD', 'CERTIFICATE'] as const) {
      expect(qrPrintedMm(k)).toBeGreaterThanOrEqual(MIN_QR_MM);
      // the template really uses that size
      expect(renderCardHtml(model({ kind: k }))).toContain(`.qr { width: ${QR_PX[k]}px; height: ${QR_PX[k]}px;`);
    }
    expect(qrPrintedMm('ID_CARD')).toBeCloseTo(21, 1);
  });

  it('the QR keeps a quiet zone of at least 4 modules and the printed module is scannable', () => {
    const svg = qrSvg(URL_OK);
    const n = qrMatrix(URL_OK).length;
    expect(svg).toContain(`viewBox="0 0 ${n + 8} ${n + 8}"`);
    expect(svg).toContain('<rect width='); // white background under the quiet zone
    // at the smallest print size a module is at least 0.4 mm
    expect(qrPrintedMm('ID_CARD') / (n + 8)).toBeGreaterThanOrEqual(0.4);
  });

  it('emits a print rule with the page size and the bleed, and the QR box does not scale in print', () => {
    const plain = renderCardHtml(model());
    expect(plain).toContain('@page { size: 85.6mm 54mm; margin: 0; }');
    const bled = renderCardHtml(model({ bleedMm: 3 }));
    expect(bled).toContain('@page { size: 91.6mm 60mm; margin: 0; }');
    expect(bled).toMatch(/@media print \{[^}]*width: 916px; height: 600px;/);
    expect(bled).toMatch(/body \{ padding: 30px;/);
    expect(renderCardHtml(model({ kind: 'CERTIFICATE', bleedMm: 3 }))).toContain('@page { size: 297mm 210mm; margin: 0; }');
  });

  it('config: CARD_BLEED_MM defaults to 0 and accepts 0 to 5', () => {
    expect(parseBleedMm(undefined)).toBe(0);
    expect(parseBleedMm('')).toBe(0);
    expect(parseBleedMm('3')).toBe(3);
    expect(parseBleedMm('2.5')).toBe(2.5);
    for (const bad of ['-1', '6', 'abc', '3mm', '1e1']) expect(() => parseBleedMm(bad), bad).toThrow(/CARD_BLEED_MM/);
  });

  it('reads page sizes from a PDF MediaBox', () => {
    const pt = (mm: number): string => ((mm * 72) / 25.4).toFixed(4);
    const pdf = Buffer.from(`<< /Type /Page /MediaBox [0 0 ${pt(85.6)} ${pt(54)}] >>`);
    const [p] = pdfPages(pdf);
    expect(p!.widthMm).toBeCloseTo(85.6, 2);
    expect(p!.heightMm).toBeCloseTo(54, 2);
  });

  it('fitPdfMediaBox trims Chrome rounding in place without changing the byte length', () => {
    const src = Buffer.from('%PDF-1.4\n<< /Type /Page /MediaBox [0 0 242.87999 154.080002] >>\nxref 0 1\n');
    const out = fitPdfMediaBox(src, 85.6, 54);
    expect(out.length).toBe(src.length);
    const [p] = pdfPages(out);
    expect(p!.widthMm).toBeCloseTo(85.6, 1);
    expect(p!.heightMm).toBeCloseTo(54, 1);
    expect(out.toString('latin1')).toContain('/MediaBox [0 1.01 242.65 154.08');
    // nothing to fit, or a page that is already smaller than asked: returned untouched
    expect(fitPdfMediaBox(Buffer.from('%PDF no box'), 85.6, 54).toString()).toBe('%PDF no box');
    expect(fitPdfMediaBox(src, 200, 54).equals(src)).toBe(true);
  });

  it('passes the configured bleed to the renderer and the template', async () => {
    const logs2: string[] = [];
    const storage = new MemoryWorkerStorage();
    let got: { html: string; kind: string; bleed: number | undefined } | undefined;
    const r: CardRenderer = {
      render: (html, kind, o) => ((got = { html, kind, bleed: o?.bleedMm }), Promise.resolve({ png: Buffer.from('P'), pdf: Buffer.from('D'), blockedRequests: 0 })),
    };
    const pool = {
      connect: () =>
        Promise.resolve({
          query: (sql: string) =>
            Promise.resolve({
              rows: /FROM credentials/.test(sql)
                ? [{
                    credential_number: 'IG-1', status: 'ACTIVE', verification_token: TOKEN, type_name: 'T', kind: 'ID_CARD', photo_key: null,
                    inst_name: 'U', logo_key: null, primary_color: '#1d4ed8', secondary_color: '#0f172a', card_title: null, attribute_schema: [],
                    payload: { credentialId: CRED, institutionId: INST, credentialNumber: 'IG-1', holder: { fullName: 'Ada', photoSha256: sha(PNG) }, attributes: {} },
                  }]
                : [],
            }),
          release: () => undefined,
        }),
    } as unknown as Pool;
    const logger2 = createLogger('debug', { write: (s: string) => void logs2.push(s) });
    await runCardRender({ pool, storage, renderer: r, verifyBaseUrl: 'https://verify.igaro.app', bleedMm: 3, logger: logger2 }, { institutionId: INST, credentialId: CRED });
    expect(got).toMatchObject({ kind: 'ID_CARD', bleed: 3 });
    expect(got!.html).toContain('@page { size: 91.6mm 60mm');
    expect(logs2.join('\n')).not.toContain(TOKEN);
  });
});

describe('photo bound to the signed hash', () => {
  it('uses the photo only when SHA-256(bytes) equals payload.holder.photoSha256', () => {
    expect(photoIfHashMatches(PNG, sha(PNG))).toEqual({ mime: 'image/png', bytes: PNG });
    expect(photoIfHashMatches(PNG, sha(PNG).toUpperCase())).toBeNull(); // payload hashes are lower-case; readSignedView lower-cases
    expect(photoIfHashMatches(PNG, sha(Buffer.from('another photo')))).toBeNull();
    expect(photoIfHashMatches(null, sha(PNG))).toBeNull();
    expect(photoIfHashMatches(PNG, 'nothex')).toBeNull();
  });

  it('refuses a hash-matching blob that is not an image', () => {
    const b = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>');
    expect(photoIfHashMatches(b, sha(b))).toBeNull();
  });
});

describe('signed payload view', () => {
  const payload = {
    credentialId: CRED,
    institutionId: INST,
    credentialNumber: 'IG-1',
    holder: { fullName: 'Ada', externalId: null, photoSha256: sha(PNG).toUpperCase() },
    attributes: { a: 'b', n: 5 },
    issuedAt: '2026-01-01T00:00:00.000Z',
    expiresAt: null,
  };
  it('reads display fields from the payload and drops non-string attributes', () => {
    const v = readSignedView(payload, { institutionId: INST, credentialId: CRED });
    expect(v).toMatchObject({ holderName: 'Ada', idNumber: null, photoSha256: sha(PNG), attributes: { a: 'b' } });
  });
  it('rejects a payload that belongs to another credential or tenant', () => {
    expect(() => readSignedView(payload, { institutionId: INST, credentialId: INST })).toThrow(CardRenderNotFoundError);
    expect(() => readSignedView(payload, { institutionId: CRED, credentialId: CRED })).toThrow(CardRenderNotFoundError);
    expect(() => readSignedView({}, { institutionId: INST, credentialId: CRED })).toThrow(CardRenderNotFoundError);
  });
});

describe('job contract', () => {
  it('validates ids and builds institution-scoped keys', () => {
    expect(parseCardRenderJobData({ institutionId: INST, credentialId: CRED, extra: 'x' })).toEqual({ institutionId: INST, credentialId: CRED });
    expect(() => parseCardRenderJobData({ institutionId: 'x', credentialId: CRED })).toThrow();
    expect(() => parseCardRenderJobData(null)).toThrow();
    expect(cardStorageKeys(INST, CRED)).toEqual({
      png: `institutions/${INST}/credentials/${CRED}/card.png`,
      pdf: `institutions/${INST}/credentials/${CRED}/card.pdf`,
    });
  });
  it('enqueue uses a per-credential singleton key and carries ids only', async () => {
    const sent: unknown[] = [];
    const ok = await enqueueCardRender(
      { send: (n, d, o) => (sent.push([n, d, o]), Promise.resolve('job-1')) },
      { institutionId: INST, credentialId: CRED },
    );
    expect(ok).toBe(true);
    expect(sent[0]).toEqual([CARD_RENDER_QUEUE, { institutionId: INST, credentialId: CRED }, { singletonKey: cardRenderSingletonKey(CRED) }]);
    expect(await enqueueCardRender({ send: () => Promise.resolve(null) }, { institutionId: INST, credentialId: CRED })).toBe(false);
  });
});

describe('config', () => {
  const base = { APP_DATABASE_URL: 'postgresql://u:p@localhost/db', SMTP_HOST: 'localhost', SMTP_FROM: 'a@b.test', WEB_BASE_URL: 'http://localhost:3000' };
  const s3 = { S3_BUCKET: 'igaro', S3_ACCESS_KEY: 'k', S3_SECRET_KEY: 's3cr3t-value', S3_ENDPOINT: 'http://localhost:9000' };
  it('is off without S3 and on with S3 + CHROME_PATH', () => {
    expect(loadWorkerConfig({ ...base, CHROME_PATH: '/x/chrome' }).cardRender).toBeUndefined();
    const c = loadWorkerConfig({ ...base, ...s3, CHROME_PATH: '/x/chrome', CHROME_NO_SANDBOX: 'true' }).cardRender;
    expect(c).toMatchObject({ chromePath: '/x/chrome', chromeNoSandbox: true, verifyBaseUrl: 'http://localhost:3000' });
  });
  it('accepts POSIX and Windows absolute CHROME_PATH', () => {
    expect(isAbsoluteChromePath('/usr/bin/chromium', 'linux')).toBe(true);
    expect(isAbsoluteChromePath('C:\\Chrome\\chrome.exe', 'win32')).toBe(true);
    expect(isAbsoluteChromePath('C:/chrome/chrome.exe', 'win32')).toBe(true);
    expect(isAbsoluteChromePath('C:chrome.exe', 'win32')).toBe(false);
    expect(isAbsoluteChromePath('chrome\\chrome.exe', 'linux')).toBe(false);
    expect(isAbsoluteChromePath('C:\\Chrome\\chrome.exe', 'linux')).toBe(false);
    expect(isAbsoluteChromePath('/usr/bin/chromium', 'darwin')).toBe(true);
    expect(loadWorkerConfig({ ...base, ...s3, CHROME_PATH: '/usr/bin/chromium' }).cardRender?.chromePath).toBe('/usr/bin/chromium');
    expect(() => loadWorkerConfig({ ...base, ...s3, CHROME_PATH: 'chrome\\chrome.exe' })).toThrow(/absolute/);
  });
  it('rejects a relative CHROME_PATH and a partial S3 config', () => {
    expect(() => loadWorkerConfig({ ...base, ...s3, CHROME_PATH: 'chrome' })).toThrow(/absolute/);
    expect(() => loadWorkerConfig({ ...base, S3_BUCKET: 'igaro' })).toThrow(/together/);
  });
});

describe('runCardRender handler', () => {
  const logs: string[] = [];
  const logger = createLogger('debug', { write: (s: string) => void logs.push(s) });
  const payload = (photoSha256: string) => ({
    credentialId: CRED,
    institutionId: INST,
    credentialNumber: 'IG-1',
    holder: { fullName: 'Ada', externalId: 'S-1', photoSha256 },
    attributes: {},
    issuedAt: '2026-01-01T00:00:00.000Z',
    expiresAt: null,
    salt: 'SALT-MUST-NOT-BE-LOGGED',
  });
  const fakePool = (row: Record<string, unknown> | undefined, queries: string[] = []): Pool =>
    ({
      connect: () =>
        Promise.resolve({
          query: (sql: string, params?: unknown[]) => {
            queries.push(`${sql.split('\n')[0]}|${JSON.stringify(params ?? [])}`);
            return Promise.resolve({ rows: /FROM credentials/.test(sql) && row ? [row] : [] });
          },
          release: () => undefined,
        }),
    }) as unknown as Pool;
  const rowFor = (p: unknown, status = 'ACTIVE') => ({
    credential_number: 'IG-1', status, payload: p, verification_token: TOKEN, type_name: 'Student ID', kind: 'ID_CARD',
    photo_key: `institutions/${INST}/holders/h/photo/p.png`, inst_name: 'Uni', logo_key: null,
    primary_color: '#1d4ed8', secondary_color: '#0f172a', card_title: null,
  });
  const renderer = (seen: string[]): CardRenderer => ({
    render: (html) => (seen.push(html), Promise.resolve({ png: Buffer.from('PNG'), pdf: Buffer.from('PDF'), blockedRequests: 0 })),
  });

  it('renders, scopes to the job institution and stores both files', async () => {
    const storage = new MemoryWorkerStorage();
    await storage.put(`institutions/${INST}/holders/h/photo/p.png`, PNG, 'image/png');
    const seen: string[] = [];
    const queries: string[] = [];
    const out = await runCardRender(
      { pool: fakePool(rowFor(payload(sha(PNG))), queries), storage, renderer: renderer(seen), verifyBaseUrl: 'https://verify.igaro.app', logger },
      { institutionId: INST, credentialId: CRED },
    );
    expect(out).toBe('rendered');
    expect(queries.some((q) => q.includes('set_config') && q.includes(INST))).toBe(true);
    expect(seen[0]).toContain('class="photo" alt="" src="data:image/png');
    expect(seen[0]).toContain(qrSvg(URL_OK));
    const keys = cardStorageKeys(INST, CRED);
    expect(storage.objects.get(keys.png)).toMatchObject({ contentType: 'image/png' });
    expect(storage.objects.get(keys.pdf)).toMatchObject({ contentType: 'application/pdf' });
    // nothing sensitive in the logs
    const all = logs.join('\n');
    for (const secret of [TOKEN, 'SALT-MUST-NOT-BE-LOGGED']) expect(all).not.toContain(secret);
  });

  it('omits the photo when its hash does not match the signed hash', async () => {
    const storage = new MemoryWorkerStorage();
    await storage.put(`institutions/${INST}/holders/h/photo/p.png`, PNG, 'image/png');
    const seen: string[] = [];
    const out = await runCardRender(
      { pool: fakePool(rowFor(payload(sha(Buffer.from('the originally issued photo'))))), storage, renderer: renderer(seen), verifyBaseUrl: 'https://verify.igaro.app', logger },
      { institutionId: INST, credentialId: CRED },
    );
    expect(out).toBe('rendered');
    expect(seen[0]).not.toContain('class="photo" alt=""');
    expect(seen[0]).toContain('class="photo ph"');
    expect(seen[0]).not.toContain(PNG.toString('base64'));
  });

  it('skips non-ACTIVE credentials and throws for unknown ones (retryable)', async () => {
    const storage = new MemoryWorkerStorage();
    const seen: string[] = [];
    const deps = (row: ReturnType<typeof rowFor> | undefined) => ({ pool: fakePool(row), storage, renderer: renderer(seen), verifyBaseUrl: 'https://verify.igaro.app', logger });
    expect(await runCardRender(deps(rowFor(payload(sha(PNG)), 'REVOKED')), { institutionId: INST, credentialId: CRED })).toBe('skipped_not_active');
    expect(seen).toHaveLength(0);
    await expect(runCardRender(deps(undefined), { institutionId: INST, credentialId: CRED })).rejects.toBeInstanceOf(CardRenderNotFoundError);
  });
});
