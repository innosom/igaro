// T-116: the public /developers page. The drift tests compare every documented field, status, error code, rate limit and
// exit code with the real code (imported where it is a runtime value, read as source where it is only a type), so the page
// cannot say something the platform no longer does. 375 px checks assert the phone classes (no browser is run here).
import { createHash, generateKeyPairSync, verify as edVerify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  CREDENTIAL_SCHEMA_VERSION,
  CREDENTIAL_TOMBSTONE_VERSION,
  SIGNATURE_DOMAIN_PREFIX,
  buildCredentialTombstone,
  canonicalize,
  computeDataHash,
  signDataHash,
  verifyDataHashSignature,
  type CredentialPayloadV1,
} from '../../../packages/core/src/index';
import { DEFAULT_VERIFY_LIMIT } from '../../api/src/config';
import { NotFoundError, RateLimitedError } from '../../api/src/errors';
import { EXIT, SNAPSHOT_EXIT } from '../../../tools/verify-cli/src/cli';
import DevelopersPage from '@/app/developers/page';
import { LEGAL_HREFS, LegalLinks } from '@/components/legal-links';
import {
  CREDENTIAL_JSON_FIELDS,
  ERASED_SCHEMA_VERSION,
  ERRORS_DOC,
  EXIT_CODES_DOC,
  KEY_FIELDS,
  KEY_STATUSES,
  PAYLOAD_FIELDS,
  PAYLOAD_HOLDER_FIELDS,
  RATE_LIMITS_DOC,
  RESULTS_DOC,
  PLATFORM_KEYS_PATH,
  SCHEMA_VERSION,
  SIGNATURE_PREFIX,
  SNAPSHOT_CLI_COMMAND,
  SNAPSHOT_OPTIONS,
  SNAPSHOT_SCHEMA_VERSION,
  VERIFY_FIELDS,
} from '@/lib/developers';
import { RESULTS } from '@/lib/verify';

vi.mock('next/headers', () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined }),
}));

const root = join(__dirname, '../../..');
const src = (p: string) => readFileSync(join(root, p), 'utf8');
const render = async () => renderToStaticMarkup(await DevelopersPage());

/** The members of the `blank` response object in VerifyService.present(): every member of a verify answer. */
function verifyMembers(): string[] {
  const s = src('apps/api/src/verify.ts');
  const m = /const blank = \{([\s\S]*?)\n {4}\};/.exec(s);
  expect(m, 'blank object in apps/api/src/verify.ts').not.toBeNull();
  return [...m![1]!.matchAll(/^\s{6}(\w+):/gm)].map((x) => x[1]!);
}

const goodPayload = (): CredentialPayloadV1 => ({
  schemaVersion: CREDENTIAL_SCHEMA_VERSION,
  credentialId: '0b0f4c1e-2a43-4a53-9f3a-6a9d4b6d2c11',
  credentialNumber: 'IG-2026-000001',
  institutionId: '5d1f0c3e-7a64-4c8e-8f0d-3b1c2a4e5f60',
  issuerKeyId: 'kid-1',
  credentialType: 'ID_CARD',
  holder: { fullName: 'Ada Obi', externalId: null, photoSha256: 'a'.repeat(64) },
  attributes: { grade: 'A' },
  issuedAt: '2026-01-01T00:00:00Z',
  expiresAt: null,
  salt: 'A'.repeat(43),
});

describe('drift: verify response', () => {
  it('documents exactly the members the API returns', () => {
    const real = verifyMembers();
    const docs = VERIFY_FIELDS.map((f) => f.name);
    for (const f of real) expect(docs, `undocumented member ${f}`).toContain(f);
    // `warning` is added only for VALID_WITH_WARNING.
    for (const f of docs) expect([...real, 'warning'], `documented member ${f} no longer exists`).toContain(f);
    expect(src('apps/api/src/verify.ts')).toContain("warning: 'INSTITUTION_SUSPENDED'");
  });

  it('documents the institution, proof and holder members that exist in the code', () => {
    const v = src('apps/api/src/verify.ts');
    const text = VERIFY_FIELDS.find((f) => f.name === 'institution')!.text;
    for (const m of ['name', 'slug', 'cardTitle', 'primaryColor', 'secondaryColor']) {
      expect(text).toContain(m);
      expect(v).toContain(`${m}:`);
    }
    const theme = src('apps/api/src/branding-theme.ts');
    for (const m of ['accentColor', 'textColor', 'backgroundColor', 'headingFont', 'bodyFont']) {
      expect(text).toContain(m);
      expect(theme).toContain(m);
    }
    const proof = VERIFY_FIELDS.find((f) => f.name === 'proof')!.text;
    for (const m of ['signedBy', 'kid', 'anchorStatus', 'payloadErased']) {
      expect(proof).toContain(m);
      expect(v).toContain(`${m}:`);
    }
    const holder = VERIFY_FIELDS.find((f) => f.name === 'holder')!.text;
    for (const m of ['fullName', 'idNumber', 'attributes', 'photoUrl']) expect(holder).toContain(m);
    expect(v).toContain('holder.idNumber');
    expect(v).toContain('holder.photoUrl');
  });

  it('documents exactly the results that exist in core and in the web parser, once each', () => {
    const doc = RESULTS_DOC.map((r) => r.code);
    expect(new Set(doc).size).toBe(doc.length);
    expect([...doc].sort()).toEqual([...RESULTS].sort());
    const core = src('packages/core/src/verify.ts');
    const union = /export type VerificationResult =([\s\S]*?);/.exec(core)![1]!;
    const real = [...union.matchAll(/'([A-Z_]+)'/g)].map((m) => m[1]!);
    expect([...doc].sort()).toEqual([...real].sort());
  });

  it('lists the results in the order the API checks them (CLAUDE.md invariant 7)', () => {
    const order = RESULTS_DOC.map((r) => r.code);
    expect(order[0]).toBe('NOT_FOUND');
    expect(order[1]).toBe('VERIFICATION_FAILED');
    expect(order.indexOf('REVOKED')).toBeLessThan(order.indexOf('EXPIRED'));
    expect(order.indexOf('EXPIRED')).toBeLessThan(order.indexOf('VALID_WITH_WARNING'));
    expect(order.at(-1)).toBe('VERIFIED');
  });
});

describe('drift: errors and rate limits', () => {
  it('error codes exist in the API with the documented status', () => {
    const byCode = Object.fromEntries(ERRORS_DOC.map((e) => [e.code, e.status]));
    const limited = new RateLimitedError(5);
    expect([limited.code, limited.statusCode]).toEqual(['RATE_LIMITED', byCode.RATE_LIMITED]);
    const nf = new NotFoundError();
    expect([nf.code, nf.statusCode]).toEqual(['NOT_FOUND', byCode.NOT_FOUND]);
    const app = src('apps/api/src/app.ts');
    expect(app).toContain("'BAD_REQUEST'");
    expect(app).toContain("'INTERNAL'");
    expect(app).toContain("reply.header('Retry-After'");
    expect(byCode.BAD_REQUEST).toBe(400);
    expect(byCode.INTERNAL).toBe(500);
  });

  it('documented limits equal the API defaults, env names and counter families exist', () => {
    expect(RATE_LIMITS_DOC.ipMax).toBe(DEFAULT_VERIFY_LIMIT.ipMax);
    expect(RATE_LIMITS_DOC.tokenMax).toBe(DEFAULT_VERIFY_LIMIT.tokenMax);
    expect(RATE_LIMITS_DOC.windowSeconds).toBe(DEFAULT_VERIFY_LIMIT.windowSeconds);
    const config = src('apps/api/src/config.ts');
    for (const n of RATE_LIMITS_DOC.envNames) expect(config).toContain(n);
    const code = src('apps/api/src/verify.ts') + src('apps/api/src/public-lookups.ts');
    for (const f of RATE_LIMITS_DOC.families) expect(code).toContain(`'${f}'`);
    // keys.json and /issuers/:slug share one counter; the issuer lookup uses the same limiter as keys.
    expect(src('apps/api/src/public-lookups.ts').match(/this\.limit\(this\.keysIp/g)).toHaveLength(2);
  });

  it('the rendered limits and codes match the data', async () => {
    const html = await render();
    expect(html).toContain(`${RATE_LIMITS_DOC.ipMax} requests per ${RATE_LIMITS_DOC.windowSeconds} seconds`);
    expect(html).toContain('Retry-After');
    for (const e of ERRORS_DOC) expect(html).toContain(`data-error-code="${e.code}"`);
  });
});

describe('drift: credential.json, payload and signing', () => {
  it('payload members and versions are the real ones', () => {
    expect(SCHEMA_VERSION).toBe(CREDENTIAL_SCHEMA_VERSION);
    expect(ERASED_SCHEMA_VERSION).toBe(CREDENTIAL_TOMBSTONE_VERSION);
    expect(SIGNATURE_PREFIX).toBe(SIGNATURE_DOMAIN_PREFIX);
    expect([...PAYLOAD_FIELDS].sort()).toEqual(Object.keys(goodPayload()).sort());
    expect([...PAYLOAD_HOLDER_FIELDS].sort()).toEqual(Object.keys(goodPayload().holder).sort());
    // The real validator accepts exactly the documented members: dropping or adding one is refused.
    expect(() => computeDataHash(goodPayload())).not.toThrow();
    for (const f of PAYLOAD_FIELDS) {
      const p = goodPayload() as unknown as Record<string, unknown>;
      delete p[f];
      expect(() => computeDataHash(p as unknown as CredentialPayloadV1), f).toThrow();
    }
    expect(() => computeDataHash({ ...goodPayload(), extra: 1 } as unknown as CredentialPayloadV1)).toThrow();
    for (const f of PAYLOAD_HOLDER_FIELDS) {
      const p = goodPayload();
      delete (p.holder as unknown as Record<string, unknown>)[f];
      expect(() => computeDataHash(p), f).toThrow();
    }
  });

  it('the documented formulas produce the real hash and signature', () => {
    const p = goodPayload();
    const dataHash = createHash('sha256').update(canonicalize(p), 'utf8').digest('hex');
    expect(computeDataHash(p)).toBe(dataHash);
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const sig = signDataHash(dataHash, privateKey);
    // Verifying over "<documented prefix>" + dataHash with plain Ed25519 succeeds.
    expect(edVerify(null, Buffer.from(SIGNATURE_PREFIX + dataHash, 'utf8'), publicKey, Buffer.from(sig, 'base64url'))).toBe(true);
    expect(verifyDataHashSignature(dataHash, sig, publicKey)).toBe(true);
  });

  it('credential.json members exist in the API and in the erased tombstone form', () => {
    const v = src('apps/api/src/public-lookups.ts');
    const body = /async holderCredentialJson[\s\S]*?\n {2}\}\n/.exec(v)![0];
    for (const f of CREDENTIAL_JSON_FIELDS) expect(body, f.name).toMatch(new RegExp(`\\b${f.name}\\b`));
    expect(body).toContain('publicKeysUrl');
    const p = goodPayload();
    const t = buildCredentialTombstone(p, computeDataHash(p), '2026-12-01T10:00:00Z');
    expect(t.schemaVersion).toBe(ERASED_SCHEMA_VERSION);
    expect(Object.keys(t)).not.toContain('salt');
    expect(Object.keys(t)).not.toContain('holder');
  });

  it('keys.json members and statuses exist in the API', () => {
    const lookups = src('apps/api/src/public-lookups.ts');
    for (const f of KEY_FIELDS) expect(lookups, f.name).toMatch(new RegExp(`\\b${f.name}:`));
    expect(lookups).toContain("alg: 'Ed25519'");
    const core = src('packages/core/src/verify.ts');
    expect(/SigningKeyStatus =([^;]*);/.exec(core)![1]!.match(/'([A-Z]+)'/g)!.map((s) => s.slice(1, -1))).toEqual(KEY_STATUSES);
    expect(src('apps/api/src/public-lookups.ts')).toContain('/^[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])$/');
  });
});

describe('drift: verify CLI', () => {
  it('documents every exit code, name and number', () => {
    expect(EXIT_CODES_DOC.map((e) => [e.name, e.code])).toEqual(Object.entries({ ...EXIT, ...SNAPSHOT_EXIT }));
    expect(EXIT_CODES_DOC.filter((e) => e.code >= 6).map((e) => e.name)).toEqual(['REVOKED', 'SUSPENDED', 'SUPERSEDED']);
    expect(EXIT_CODES_DOC.find((e) => e.name === 'ERASED')!.code).toBe(5);
  });

  it('the install and run commands match the package and the real option names', () => {
    const pkg = JSON.parse(src('tools/verify-cli/package.json')) as { name: string; bin: Record<string, string> };
    const docs = readFileSync(join(__dirname, 'lib/developers.ts'), 'utf8');
    expect(docs).toContain(`pnpm --filter ${pkg.name} build`);
    const bin = Object.values(pkg.bin)[0]!.replace(/^\.\//, '').replace(/^/, 'tools/verify-cli/');
    expect(docs).toContain(`node ${bin}`);
    const cli = src('tools/verify-cli/src/cli.ts');
    for (const o of ['--keys', '--keys-url', '--json', '--now']) expect(cli).toContain(o);
  });

  it('documents the status snapshot: options, schema version and platform keys path match the real code', () => {
    const cli = src('tools/verify-cli/src/cli.ts');
    for (const o of SNAPSHOT_OPTIONS) expect(cli, o.name).toContain(o.name.split(' ')[0]!);
    // Every option the CLI parses, other than the general ones, is documented in the status list table (T-133).
    const block = /options: \{([\s\S]*?)\n {6}\},/.exec(cli);
    expect(block, 'parseArgs options in tools/verify-cli/src/cli.ts').not.toBeNull();
    const parsed = [...block![1]!.matchAll(/^\s+'?([a-z0-9-]+)'?: \{/gm)].map((x) => `--${x[1]}`);
    expect(parsed).toContain('--trust-platform-key-only');
    const general = ['--keys', '--keys-url', '--json', '--now', '--help'];
    const documented = SNAPSHOT_OPTIONS.map((o) => o.name.split(' ')[0]!);
    expect(parsed.filter((o) => !general.includes(o)).sort()).toEqual([...documented].sort());
  });

  it('documents that --expect-sha256 is required with a status snapshot and what --trust-platform-key-only does (T-133)', () => {
    const expectOpt = SNAPSHOT_OPTIONS.find((o) => o.name.startsWith('--expect-sha256'))!;
    expect(expectOpt.text).toContain('Required');
    const trust = SNAPSHOT_OPTIONS.find((o) => o.name === '--trust-platform-key-only')!;
    expect(trust.text).toContain('tiedToInstitution');
    expect(src('tools/verify-cli/src/cli.ts')).toContain('"tiedToInstitution": false');
    expect(EXIT_CODES_DOC.find((e) => e.code === 3)!.text).toContain('--expect-sha256');
    expect(SNAPSHOT_CLI_COMMAND).toContain('--expect-sha256');
    expect(src('packages/core/src/index.ts') + src('packages/core/src/status-snapshot.ts')).toContain(SNAPSHOT_SCHEMA_VERSION);
    expect(src('apps/api/src/public-lookups.ts') + src('apps/api/src/app.ts')).toContain(PLATFORM_KEYS_PATH);
  });
});

describe('/developers render', () => {
  it('shows every section, result, field, exit code and the CLI link', async () => {
    const html = await render();
    expect(html).toContain('GET /api/v1/verify/:token');
    expect(html).toContain('credential.json');
    expect(html).toContain('GET /i/:slug/keys.json');
    expect(html).toContain('SHA-256(JCS(payload))');
    expect(html).toContain('igaro.credential.sig.v1:');
    for (const id of ['verify', 'credential', 'signing', 'keys', 'limits', 'cli']) expect(html).toContain(`data-dev-section="${id}"`);
    for (const r of RESULTS_DOC) expect(html).toContain(`data-result="${r.code}"`);
    expect(html).toContain('VERIFICATION FAILED');
    expect(html).toContain('VALID WITH WARNING');
    for (const e of EXIT_CODES_DOC) expect(html).toContain(`data-exit-name="${e.name}"`);
    expect(html).toContain('href="https://github.com/innosom/igaro/tree/main/tools/verify-cli"');
    expect(html).toContain('ERASED');
  });

  it('needs no key or sign-up and holds no data from the API', async () => {
    const calls: string[] = [];
    vi.stubGlobal('fetch', async (u: string) => {
      calls.push(String(u));
      return new Response('{}');
    });
    const html = await render();
    vi.unstubAllGlobals();
    expect(calls).toHaveLength(0);
    expect(html).toContain('no API keys');
  });

  it('is linked from the footer of the public pages and not from the dashboard footer', () => {
    expect(LEGAL_HREFS.developers).toBe('/developers');
    const withLink = renderToStaticMarkup(<LegalLinks withDevelopers />);
    expect(withLink).toContain('href="/developers"');
    expect(withLink).toMatch(/min-h-11[^>]*>\s*Developers/);
    expect(LEGAL_HREFS.continuity).toBe('/continuity');
    expect(withLink).toContain('href="/continuity"');
    expect(withLink).toMatch(/min-h-11[^>]*>\s*Continuity/);
    expect(renderToStaticMarkup(<LegalLinks />)).not.toContain('/developers');
    expect(renderToStaticMarkup(<LegalLinks />)).not.toContain('/continuity');
    for (const f of ['components/ui.tsx', 'components/legal-page.tsx', 'app/i/[slug]/page.tsx', 'app/developers/page.tsx', 'app/continuity/page.tsx']) {
      expect(readFileSync(join(__dirname, f), 'utf8'), f).toContain('<LegalLinks withDevelopers');
    }
    expect(readFileSync(join(__dirname, 'components/dashboard-shell.tsx'), 'utf8')).not.toContain('withDevelopers');
  });

  it('the verification and holder pages reach the link through VerifiedByIgaro', () => {
    for (const f of ['app/v/[token]/page.tsx', 'app/h/[token]/page.tsx']) {
      expect(readFileSync(join(__dirname, f), 'utf8'), f).toContain('VerifiedByIgaro');
    }
  });
});

describe('/developers at 375 px', () => {
  it('has no table, no fixed widths, wrapping code, 44 px links and a bounded column', async () => {
    const html = await render();
    expect(html).not.toContain('<table');
    expect(html).not.toMatch(/\bw-\[\d+px\]|\bmin-w-\[|\boverflow-x-scroll|whitespace-nowrap|whitespace-pre(?!-wrap)/);
    expect(html).toContain('max-w-2xl');
    expect(html).toContain('whitespace-pre-wrap break-all');
    expect(html).toContain('break-all font-mono');
    expect(html).toContain('break-words');
    // Every link on the page is a 44 px target (footer links come from LegalLinks, in-page links carry min-h-11).
    const anchors = [...html.matchAll(/<a [^>]*>/g)].map((m) => m[0]);
    expect(anchors.length).toBeGreaterThan(8);
    for (const a of anchors) expect(a, a).toContain('min-h-11');
  });

  it('is readable in both themes: only theme tokens, no white text on amber', async () => {
    const html = await render();
    expect(html).toContain('bg-page text-ink');
    expect(html).not.toMatch(/text-white[^"]*bg-\[#F5A524\]|bg-\[#F5A524\][^"]*text-white/);
  });
});
