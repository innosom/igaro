// Public lookups (T-033, ADR 0023): GET /i/:slug/keys.json (site root, not under /api/v1) and GET /api/v1/holder/:holderToken.
// No session, no migration: both use narrow lookup policies from the init migration (app.institution_slug, app.holder_token_hash).
// Never returned: private key material, internal ids, credential numbers, salt, holder token. Never logged: tokens.
import { createHash } from 'node:crypto';
import type { FastifyBaseLogger, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { verifyCredentialIntegrity } from '@igaro/core';
import { cardStorageKeys } from '@igaro/worker/producer';
import { CARD_RETRY_AFTER_SECONDS, CARD_URL_SECONDS } from './card-endpoints.js';
import { DEFAULT_VERIFY_LIMIT } from './config.js';
import type { Db } from './db.js';
import { AppError, NotFoundError, RateLimitedError } from './errors.js';
import type { ObjectStorage } from './storage.js';
import type { OpsAlertQueue } from './notifications.js';
import { raiseOpsAlert } from './ops-alert.js';
import { PgRateLimiter } from './rate-limit.js';
import type { VerifyRateLimit } from './verify.js';

const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])$/;
const TOKEN_RE = /^[A-Za-z0-9_-]{22}$/; // 128-bit token, base64url
const sha256Hex = (s: string): string => createHash('sha256').update(s).digest('hex');

export interface PublicLookupContext {
  db: Db;
  hashIp: (ip: string | undefined) => string | undefined;
  rateLimit?: VerifyRateLimit | undefined;
  storage?: ObjectStorage | undefined;
  log?: FastifyBaseLogger | undefined;
  /** Ops alert email on a card integrity failure (T-065). Omitted = log only. */
  opsAlerts?: OpsAlertQueue | undefined;
  /**
   * Platform audit-head public keys for GET /.well-known/igaro-platform-keys.json (ADR 0075 D6), from config
   * (AUDIT_HEAD_PUBLIC_KEYS plus AUDIT_HEAD_KEYS_META). Public keys only. Empty = the endpoint answers 404.
   */
  platformKeys?: PlatformKeyEntry[] | undefined;
}

export interface PlatformKeyEntry {
  kid: string;
  publicKey: string;
  status: 'ACTIVE' | 'RETIRED' | 'COMPROMISED';
  createdAt: string | null;
  retiredAt: string | null;
}

/** Join the configured keys with their optional metadata (a key without metadata is ACTIVE with no dates), sorted by kid. */
export function platformKeyEntries(
  keys: Record<string, string> | undefined,
  meta: Record<string, { status: PlatformKeyEntry['status']; createdAt: string | null; retiredAt: string | null }> | undefined,
): PlatformKeyEntry[] {
  return Object.entries(keys ?? {})
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([kid, publicKey]) => ({
      kid,
      publicKey,
      status: meta?.[kid]?.status ?? 'ACTIVE',
      createdAt: meta?.[kid]?.createdAt ?? null,
      retiredAt: meta?.[kid]?.retiredAt ?? null,
    }));
}

/** Upper bound on the storage check that decides whether the card links are shown. */
const CARD_PROBE_MS = 500;

interface IssuerLookup {
  name: string;
  status: string;
  createdAt: Date;
  keys: Record<string, unknown>[];
}

export class PublicLookupService {
  private readonly keysIp: PgRateLimiter;
  private readonly platformKeysIp: PgRateLimiter;
  private readonly holderIp: PgRateLimiter;
  private readonly holderMiss: PgRateLimiter;

  private async cardExists(institutionId: string, credentialId: string, ext: 'png' | 'pdf'): Promise<boolean> {
    const storage = this.ctx.storage;
    if (!storage) return false;
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        storage.exists(cardStorageKeys(institutionId, credentialId)[ext]),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), CARD_PROBE_MS);
        }),
      ]);
    } catch {
      return false;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  constructor(private readonly ctx: PublicLookupContext) {
    const rl = ctx.rateLimit ?? DEFAULT_VERIFY_LIMIT;
    const mk = (family: string, max: number) => new PgRateLimiter({ db: ctx.db, family, max, windowSeconds: rl.windowSeconds, onError: 'open' });
    this.keysIp = mk('keys-ip', rl.ipMax);
    this.platformKeysIp = mk('platform-keys-ip', rl.ipMax);
    this.holderIp = mk('holder-ip', rl.ipMax);
    this.holderMiss = mk('holder-miss', rl.tokenMax);
  }

  private async limit(l: PgRateLimiter, req: FastifyRequest): Promise<void> {
    const wait = await l.consume(this.ctx.hashIp(req.ip) ?? 'unknown');
    if (wait > 0) throw new RateLimitedError(wait);
  }

  /**
   * The one keys lookup (ADR 0073 D3): slug check, narrow lookup policy, explicit columns, oldest first.
   * Used by keys.json and GET /issuers/:slug; null means 404 for both (D5). Does no rate limiting.
   */
  private async lookupIssuer(slug: string): Promise<IssuerLookup | null> {
    if (!SLUG_RE.test(slug)) return null;
    const found = await this.ctx.db.withLookup({ 'app.institution_slug': slug }, async (c) => {
      const inst = (
        await c.query<{ id: string; name: string; status: string; created_at: Date }>(
          `SELECT id, name, status::text AS status, created_at FROM institutions WHERE slug = $1`,
          [slug],
        )
      ).rows[0];
      if (!inst) return null;
      await c.query(`SELECT set_config('app.institution_id', $1, true)`, [inst.id]);
      // Explicit column list: the encrypted private key is never selected.
      const rows = (
        await c.query<{ kid: string; algorithm: string; public_key: string; status: string; created_at: Date; retired_at: Date | null }>(
          `SELECT kid, algorithm, public_key, status::text AS status, created_at, retired_at
             FROM institution_keys WHERE institution_id = $1 ORDER BY created_at, kid`,
          [inst.id],
        )
      ).rows;
      return { inst, rows };
    });
    if (!found) return null;
    return {
      name: found.inst.name,
      status: found.inst.status,
      createdAt: found.inst.created_at,
      keys: found.rows.map((k) => ({
        kid: k.kid,
        alg: 'Ed25519',
        publicKey: k.public_key,
        status: k.status,
        createdAt: k.created_at.toISOString(),
        retiredAt: k.retired_at ? k.retired_at.toISOString() : null,
      })),
    };
  }

  async keys(slug: string, req: FastifyRequest): Promise<{ keys: Record<string, unknown>[] }> {
    await this.limit(this.keysIp, req);
    const found = await this.lookupIssuer(slug);
    if (!found) throw new NotFoundError();
    return { keys: found.keys };
  }

  /**
   * ADR 0075 D6: the platform audit-head public keys, keys.json shape. Public, per-IP rate limited like keys.json (the limiter
   * key is the keyed IP hash; nothing else is stored). No private data: config holds the public halves only.
   */
  async platformKeys(req: FastifyRequest): Promise<{ keys: Record<string, unknown>[] }> {
    await this.limit(this.platformKeysIp, req);
    const keys = this.ctx.platformKeys ?? [];
    if (keys.length === 0) throw new NotFoundError();
    return {
      keys: keys.map((k) => ({
        kid: k.kid,
        alg: 'Ed25519',
        publicKey: k.publicKey,
        status: k.status,
        createdAt: k.createdAt,
        retiredAt: k.retiredAt,
      })),
    };
  }

  /** ADR 0073: public institution facts. Same limiter, same 404 predicate and same keys array as keys.json. */
  async issuer(slug: string, req: FastifyRequest): Promise<Record<string, unknown>> {
    await this.limit(this.keysIp, req);
    const found = await this.lookupIssuer(slug);
    if (!found) throw new NotFoundError();
    return {
      institution: { name: found.name, slug, status: found.status, onIgaroSince: found.createdAt.toISOString().slice(0, 10) },
      keys: found.keys,
      links: { page: `/i/${slug}`, keys: `/i/${slug}/keys.json` },
    };
  }

  async holderView(token: string, req: FastifyRequest): Promise<Record<string, unknown>> {
    await this.limit(this.holderIp, req);
    const miss = async (): Promise<never> => {
      const wait = await this.holderMiss.consume(sha256Hex(token));
      if (wait > 0) throw new RateLimitedError(wait);
      throw new NotFoundError();
    };
    if (!TOKEN_RE.test(token)) return await miss();
    const hash = sha256Hex(token);
    const found = await this.ctx.db.withLookup({ 'app.holder_token_hash': hash }, async (c) => {
      const cr = (
        await c.query<{
          id: string;
          institution_id: string;
          holder_id: string;
          status: string;
          verification_token: string;
          issued_at: Date | null;
          expires_at: Date | null;
          type_id: string;
          erased_at: Date | null;
        }>(
          `SELECT id, institution_id, holder_id, status::text AS status, verification_token, issued_at, expires_at, type_id, erased_at
             FROM credentials WHERE holder_token_hash = $1`,
          [hash],
        )
      ).rows[0];
      // ADR 0069 D4: an erased credential answers the same uniform 404 as an unknown token (no further queries).
      if (!cr || cr.status === 'DRAFT' || cr.erased_at !== null) return null;
      await c.query(`SELECT set_config('app.institution_id', $1, true)`, [cr.institution_id]);
      const inst = (
        await c.query<{ name: string; slug: string; card_title: string | null; primary_color: string; secondary_color: string; logo_key: string | null }>(
          `SELECT name, slug, card_title, primary_color, secondary_color, logo_key FROM institutions WHERE id = $1`,
          [cr.institution_id],
        )
      ).rows[0];
      const holder = (
        await c.query<{ full_name: string }>(`SELECT full_name FROM credential_holders WHERE id = $1 AND institution_id = $2`, [cr.holder_id, cr.institution_id])
      ).rows[0];
      const type = (
        await c.query<{ code: string; name: string; kind: string }>(
          `SELECT code, name, kind::text AS kind FROM credential_types WHERE id = $1 AND institution_id = $2`,
          [cr.type_id, cr.institution_id],
        )
      ).rows[0];
      return inst && holder && type ? { cr, inst, holder, type } : null;
    });
    if (!found) return await miss();
    const { cr, inst, holder, type } = found;
    const expired = cr.status === 'ACTIVE' && cr.expires_at !== null && cr.expires_at.getTime() <= Date.now();
    const vt = cr.verification_token;
    const cardLive = cr.status === 'ACTIVE' && !expired;
    // A card link is offered only once the worker has stored the file (otherwise the download is a 404). One cheap HEAD per
    // format, in parallel, bounded to CARD_PROBE_MS; a slow or failing store simply means "not ready yet", never a slow page.
    const [pngReady, pdfReady] = cardLive
      ? await Promise.all([this.cardExists(cr.institution_id, cr.id, 'png'), this.cardExists(cr.institution_id, cr.id, 'pdf')])
      : [false, false];
    return {
      holder: { fullName: holder.full_name },
      institution: {
        name: inst.name,
        slug: inst.slug,
        cardTitle: inst.card_title,
        primaryColor: inst.primary_color,
        secondaryColor: inst.secondary_color,
      },
      // The holder token opens exactly the credential it was issued with (ADR 0023): one entry.
      credentials: [
        {
          verificationToken: vt,
          type: { code: type.code, name: type.name, kind: type.kind },
          status: expired ? 'EXPIRED' : cr.status,
          issuedAt: cr.issued_at ? cr.issued_at.toISOString() : null,
          expiresAt: cr.expires_at ? cr.expires_at.toISOString() : null,
          links: {
            verify: `/v/${vt}`,
            // Owner decision 8 (ADR 0091): the signed file is served only through the holder token.
            credentialJson: `/api/v1/holder/${token}/credential.json`,
            publicKeys: `/i/${inst.slug}/keys.json`,
            // Token-authenticated downloads (ADR 0031); offered only while the credential is ACTIVE and unexpired.
            card: pngReady ? `/api/v1/holder/${token}/card.png` : null,
            cardPdf: pdfReady ? `/api/v1/holder/${token}/card.pdf` : null,
          },
        },
      ],
    };
  }

  /**
   * The holder's signed file (owner decision 8, ADR 0091): `{payload, dataHash, signature, kid, publicKeysUrl, erased}`, served as
   * stored (the verifier detects tampering). Same lookup, limits, miss counter and uniform 404 as the holder view. Unknown,
   * malformed, draft and erased tokens, and a verification token used here, all give the same 404. Every other status is served.
   */
  async holderCredentialJson(token: string, req: FastifyRequest): Promise<Record<string, unknown>> {
    await this.limit(this.holderIp, req);
    const miss = async (): Promise<never> => {
      const wait = await this.holderMiss.consume(sha256Hex(token));
      if (wait > 0) throw new RateLimitedError(wait);
      throw new NotFoundError();
    };
    if (!TOKEN_RE.test(token)) return await miss();
    const hash = sha256Hex(token);
    const found = await this.ctx.db.withLookup({ 'app.holder_token_hash': hash }, async (c) => {
      const cr = (
        await c.query<{ payload: unknown; data_hash: string; signature: string; issuer_kid: string; status: string; institution_id: string; erased_at: Date | null }>(
          `SELECT payload, data_hash, signature, issuer_kid, status::text AS status, institution_id, erased_at
             FROM credentials WHERE holder_token_hash = $1`,
          [hash],
        )
      ).rows[0];
      // Same predicate as the holder view: an erased credential (ADR 0069 D4) answers like an unknown token.
      if (!cr || cr.status === 'DRAFT' || cr.erased_at !== null) return null;
      await c.query(`SELECT set_config('app.institution_id', $1, true)`, [cr.institution_id]);
      const slug = (await c.query<{ slug: string }>(`SELECT slug FROM institutions WHERE id = $1`, [cr.institution_id])).rows[0]?.slug;
      return slug ? { cr, slug } : null;
    });
    if (!found) return await miss();
    return {
      payload: found.cr.payload,
      dataHash: found.cr.data_hash,
      signature: found.cr.signature,
      kid: found.cr.issuer_kid,
      publicKeysUrl: `/i/${found.slug}/keys.json`,
      erased: false,
    };
  }

  /** Holder card download (ADR 0031): the ADR 0029 serve-only-what-verifies rules, authenticated by the holder token. */
  async holderCard(token: string, ext: 'png' | 'pdf', req: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    await this.limit(this.holderIp, req);
    const miss = async (): Promise<never> => {
      const wait = await this.holderMiss.consume(sha256Hex(token));
      if (wait > 0) throw new RateLimitedError(wait);
      throw new NotFoundError();
    };
    if (!TOKEN_RE.test(token)) return await miss();
    const hash = sha256Hex(token);
    const row = await this.ctx.db.withLookup({ 'app.holder_token_hash': hash }, async (c) => {
      const cr = (
        await c.query<{
          id: string;
          institution_id: string;
          status: string;
          payload: unknown;
          data_hash: string;
          signature: string;
          issuer_kid: string;
          erased_at: Date | null;
        }>(
          `SELECT id, institution_id, status::text AS status, payload, data_hash, signature, issuer_kid, erased_at
             FROM credentials WHERE holder_token_hash = $1`,
          [hash],
        )
      ).rows[0];
      // Erased credentials hold a tombstone, not a signed payload: uniform 404 before the integrity check (no false alert).
      if (!cr || cr.status === 'DRAFT' || cr.erased_at !== null) return null;
      await c.query(`SELECT set_config('app.institution_id', $1, true)`, [cr.institution_id]);
      const key = (
        await c.query<{ public_key: string; status: string }>(
          `SELECT public_key, status::text AS status FROM institution_keys WHERE institution_id = $1 AND kid = $2`,
          [cr.institution_id, cr.issuer_kid],
        )
      ).rows[0];
      return { cr, key };
    });
    if (!row) return await miss();
    const { cr, key } = row;
    const payload = cr.payload as { credentialId?: unknown; institutionId?: unknown; expiresAt?: unknown } | null;
    const ok =
      !!key &&
      key.status !== 'COMPROMISED' &&
      payload?.credentialId === cr.id &&
      payload?.institutionId === cr.institution_id &&
      verifyCredentialIntegrity(cr.payload, cr.data_hash, cr.signature, key.public_key) === 'OK';
    if (!ok) {
      this.ctx.log?.error(
        { event: 'card.integrity_failure', institutionId: cr.institution_id, credentialId: cr.id, via: 'holder' },
        'stored credential failed integrity check; card not served',
      );
      raiseOpsAlert(this.ctx.opsAlerts, this.ctx.log, { kind: 'CARD_INTEGRITY_FAILURE', institutionId: cr.institution_id, credentialId: cr.id });
      return await miss();
    }
    // Integrity first (invariant 7), then state. Expiry comes from the signed payload.
    const exp = payload?.expiresAt;
    const expired = typeof exp === 'string' && Date.parse(exp) <= Date.now();
    if (cr.status !== 'ACTIVE' || expired) return await miss();

    const storage = this.ctx.storage;
    if (!storage) throw new AppError(503, 'STORAGE_UNAVAILABLE', 'Cards are not available right now');
    const storageKey = cardStorageKeys(cr.institution_id, cr.id)[ext];
    let url: string;
    try {
      if (!(await storage.exists(storageKey))) {
        void reply.header('Retry-After', String(CARD_RETRY_AFTER_SECONDS));
        return reply.status(404).send({ error: { code: 'CARD_NOT_READY', message: 'The card is not ready yet' } });
      }
      url = await storage.signedGetUrl(storageKey, CARD_URL_SECONDS);
    } catch {
      this.ctx.log?.error(
        { event: 'card.storage_failed', institutionId: cr.institution_id, credentialId: cr.id, via: 'holder' },
        'card storage lookup failed',
      );
      throw new AppError(503, 'STORAGE_UNAVAILABLE', 'Cards are not available right now');
    }
    // The URL is a bearer credential: only in the Location header, never logged.
    this.ctx.log?.info(
      { event: 'card.served', institutionId: cr.institution_id, credentialId: cr.id, format: ext, via: 'holder' },
      'card redirect issued',
    );
    return reply.redirect(url, 302);
  }
}

export function registerPublicKeys(app: FastifyInstance, svc: PublicLookupService): void {
  app.get('/i/:slug/keys.json', async (req, reply) => {
    void reply.header('Cache-Control', 'no-store');
    return svc.keys(String((req.params as { slug?: unknown }).slug ?? ''), req);
  });
  // ADR 0075 D6: site root, like keys.json. Same limiter family settings; the body is configuration, never secret.
  app.get('/.well-known/igaro-platform-keys.json', async (req, reply) => {
    void reply.header('Cache-Control', 'no-store');
    return svc.platformKeys(req);
  });
}

export function registerHolderView(api: FastifyInstance, svc: PublicLookupService): void {
  api.get('/issuers/:slug', async (req, reply) => {
    void reply.header('Cache-Control', 'no-store');
    return svc.issuer(String((req.params as { slug?: unknown }).slug ?? ''), req);
  });
  api.get('/holder/:holderToken', async (req, reply) => {
    void reply.header('Cache-Control', 'no-store');
    void reply.header('Referrer-Policy', 'no-referrer');
    return svc.holderView(String((req.params as { holderToken?: unknown }).holderToken ?? ''), req);
  });
  api.get('/holder/:holderToken/credential.json', async (req, reply) => {
    void reply.header('Cache-Control', 'no-store');
    void reply.header('Referrer-Policy', 'no-referrer');
    return svc.holderCredentialJson(String((req.params as { holderToken?: unknown }).holderToken ?? ''), req);
  });
  for (const ext of ['png', 'pdf'] as const) {
    api.get(`/holder/:holderToken/card.${ext}`, async (req, reply) => {
      void reply.header('Cache-Control', 'no-store');
      void reply.header('Referrer-Policy', 'no-referrer');
      return svc.holderCard(String((req.params as { holderToken?: unknown }).holderToken ?? ''), ext, req, reply);
    });
  }
}
