// T-066: branded mail. Test values only.
import { describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { renderAccountMail, createAccountMailHandler } from './account-mail.js';
import { renderHolderMail } from './holder-delivery.js';
import { sealAccountMail } from './account-mail-job.js';
import { renderOpsAlert } from './ops-alert.js';
import { DEFAULT_BRAND, IGARO_LOGO_CID, LOGO_CID, brandAttachments, platformAttachments, createBrandLoader, normaliseBrand, wrapHtml } from './mail-layout.js';
import { MemoryWorkerStorage } from './card-storage.js';

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16)]);
const TOKEN = 'tok_ABCDEFGHIJKLMNOPQRSTUV';
const INST = '11111111-1111-4111-8111-111111111111';
const brand = normaliseBrand({ name: 'Uni <b>X</b>', primaryColor: '#ff0000', secondaryColor: '#00ff00', logo: { mime: 'image/png', bytes: PNG } });
const BASE = 'https://app.igaro.test';
const invite = { kind: 'INVITE', to: 'a@school.test', token: TOKEN, expiresAt: new Date('2026-11-25T13:00:00Z'), institutionId: INST } as const;
const reset = { kind: 'PASSWORD_RESET', to: 'a@school.test', token: TOKEN, expiresAt: new Date('2026-11-25T13:00:00Z') } as const;
const holder = { holderName: 'Ada', typeName: 'Staff ID', institutionName: 'Uni', link: `${BASE}/h/${TOKEN}` };

const hrefs = (html: string): string[] => [...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1]!);
const srcs = (html: string): string[] => [...html.matchAll(/src="([^"]*)"/g)].map((m) => m[1]!);

describe('branded layout', () => {
  it('holder mail uses institution name and colours, escapes the name, adds the iGARO footer lockup, and has no remote resources', () => {
    const m = renderHolderMail(holder, brand);
    expect(m.html).toContain('#ff0000');
    expect(m.html).not.toContain('<b>X</b>');
    expect(srcs(m.html)).toEqual([`cid:${LOGO_CID}`, `cid:${IGARO_LOGO_CID}`]);
    expect(m.html).not.toMatch(/https?:\/\/[^"]*\.(png|jpg|gif)|url\(|<link|<script|@import/i);
    expect(m.html).not.toMatch(/width="1"|height="1"/);
  });

  it('platform mail (invite, reset, ops alert) uses the iGARO lockup, Ink on Amber, Paper, and no remote resources', () => {
    const ops = renderOpsAlert({ kind: 'JOB_FAILED', queue: 'q<x>' } as never, new Date('2026-12-02T00:00:00Z'));
    for (const m of [renderAccountMail(invite, BASE), renderAccountMail(reset, BASE), ops]) {
      expect(srcs(m.html)).toEqual([`cid:${IGARO_LOGO_CID}`]);
      expect(m.html).toContain('#F6F3EC');
      expect(m.html).toContain('#17181C');
      expect(m.html).not.toMatch(/https?:\/\/[^"]*\.(png|jpg|gif)|url\(|<link|<script|@import/i);
      expect(m.html).not.toContain('#ff0000');
    }
    for (const m of [renderAccountMail(invite, BASE), renderAccountMail(reset, BASE)]) {
      expect(m.html).toMatch(/background:#F5A524;color:#17181C/);
    }
    expect(ops.html).not.toContain('q<x>');
    expect(platformAttachments()).toHaveLength(1);
    expect(platformAttachments()[0]).toMatchObject({ cid: IGARO_LOGO_CID, contentType: 'image/png' });
    expect(platformAttachments()[0]!.content.subarray(0, 4).toString('hex')).toBe('89504e47');
  });

  it('has exactly one link per mail, to WEB_BASE_URL, and the token appears only in it', () => {
    const cases = [
      { m: renderAccountMail(invite, BASE), link: `${BASE}/invite/accept#token=${TOKEN}` },
      { m: renderAccountMail(reset, BASE), link: `${BASE}/password-reset#token=${TOKEN}` },
      { m: renderHolderMail(holder, brand), link: holder.link },
    ];
    for (const { m, link } of cases) {
      expect(hrefs(m.html)).toEqual([link]);
      expect(m.html.split(TOKEN).length - 1).toBe(1);
      expect(m.text.split(TOKEN).length - 1).toBe(1);
      expect(m.subject).not.toContain(TOKEN);
    }
  });

  it('always has a plain-text part, and works without branding', () => {
    for (const m of [renderAccountMail(invite, BASE), renderAccountMail(reset, BASE), renderHolderMail(holder)]) {
      expect(m.text.length).toBeGreaterThan(20);
      expect(m.text).not.toContain('<');
      expect(srcs(m.html)).toEqual([`cid:${IGARO_LOGO_CID}`]);
    }
  });

  it('rejects hostile colours and non-PNG/JPEG logos', () => {
    const b = normaliseBrand({ name: 'X', primaryColor: 'red;}</style><script>', secondaryColor: 'url(http://x)', logo: { mime: 'image/webp', bytes: PNG } });
    const html = wrapHtml('<p>x</p>', b);
    expect(html).not.toContain('<script');
    expect(html).not.toContain('url(');
    expect(b.logo).toBeNull();
    expect(brandAttachments(b).map((a) => a.cid)).toEqual([IGARO_LOGO_CID]);
  });

  it('keeps a domain-like institution name from becoming a clickable link', () => {
    const html = wrapHtml('<p>x</p>', normaliseBrand({ name: 'Login at evil.example' }));
    expect(html).not.toContain('evil.example');
    expect(html).toContain('evil.&#8203;example');
  });

  it('attaches the logo inline by CID', () => {
    const list = brandAttachments(brand);
    expect(list.map((a) => a.cid)).toEqual([IGARO_LOGO_CID, LOGO_CID]);
    expect(list[1]).toMatchObject({ contentDisposition: 'inline', contentType: 'image/png' });
    expect(brandAttachments(null).map((a) => a.cid)).toEqual([IGARO_LOGO_CID]);
  });
});

describe('handler with branding', () => {
  it('sends an invite with the iGARO brand and lockup attachment, never the institution brand', async () => {
    const key = Buffer.alloc(32, 7);
    const sent: Record<string, unknown>[] = [];
    const handle = createAccountMailHandler({
      transport: { sendMail: (m: Record<string, unknown>) => { sent.push(m); return Promise.resolve({}); } } as never,
      from: 'noreply@igaro.test',
      webBaseUrl: BASE,
      key,
      brand: () => Promise.resolve(brand),
      now: () => new Date('2026-11-25T12:00:00Z'),
    });
    expect(await handle(sealAccountMail(invite, key))).toBe('sent');
    expect(sent[0]!.attachments).toHaveLength(1);
    expect(String(sent[0]!.html)).toContain('#F5A524');
    expect(String(sent[0]!.html)).not.toContain('#ff0000');
  });

  it('still sends when the brand loader fails', async () => {
    const key = Buffer.alloc(32, 7);
    const sent: unknown[] = [];
    const handle = createAccountMailHandler({
      transport: { sendMail: (m: unknown) => { sent.push(m); return Promise.resolve({}); } } as never,
      from: 'noreply@igaro.test',
      webBaseUrl: BASE,
      key,
      brand: () => Promise.reject(new Error('boom')),
      now: () => new Date('2026-11-25T12:00:00Z'),
    });
    expect(await handle(sealAccountMail(invite, key))).toBe('sent');
    expect(sent).toHaveLength(1);
  });
});

describe('createBrandLoader', () => {
  const fakePool = (row: unknown, fail = false): Pool =>
    ({
      connect: () =>
        Promise.resolve({
          query: (sql: string) => (fail && /FROM institutions/.test(sql) ? Promise.reject(new Error('x')) : Promise.resolve({ rows: /FROM institutions/.test(sql) && row ? [row] : [] })),
          release: () => undefined,
        }),
    }) as unknown as Pool;

  it('loads name, colours and logo from the institution own prefix only', async () => {
    const storage = new MemoryWorkerStorage();
    await storage.put(`institutions/${INST}/logo/a.png`, PNG, 'image/png');
    await storage.put('institutions/other/logo/a.png', PNG, 'image/png');
    const row = { name: 'Uni', logo_key: `institutions/${INST}/logo/a.png`, primary_color: '#112233', secondary_color: '#445566' };
    const b = await createBrandLoader({ pool: fakePool(row), storage })(INST);
    expect(b).toMatchObject({ name: 'Uni', primaryColor: '#112233' });
    expect(b.logo?.mime).toBe('image/png');
    const foreign = await createBrandLoader({ pool: fakePool({ ...row, logo_key: 'institutions/other/logo/a.png' }), storage })(INST);
    expect(foreign.logo).toBeNull();
    const traversal = await createBrandLoader({ pool: fakePool({ ...row, logo_key: `institutions/${INST}/logo/../../other/logo/a.png` }), storage })(INST);
    expect(traversal.logo).toBeNull();
  });

  it('falls back to the default brand when the database fails or the row is missing', async () => {
    expect(await createBrandLoader({ pool: fakePool(null, true), storage: null })(INST)).toEqual(DEFAULT_BRAND);
    expect(await createBrandLoader({ pool: fakePool(null), storage: null })(INST)).toEqual(DEFAULT_BRAND);
  });
});
