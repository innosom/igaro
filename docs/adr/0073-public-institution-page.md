# ADR 0073: Public institution page at /i/:slug

Status: accepted (recommended options taken under the owner's standing permission; the owner can overrule any item)

Task: T-114 (decision), T-115 (build). Builds on ADR 0003 (hashed IPs, proxy trust), ADR 0022 (public verification),
ADR 0023 (keys.json), ADR 0040 (shared rate limiter), ADR 0052 R5 (the verification result is never themed),
ADR 0072 (rename).

## Context
Verifiers see "signed by <institution>" on `/v/:token` but have nowhere to check who that institution is on iGARO, whether
it is in good standing, and which keys it signs with, other than the raw `/i/:slug/keys.json`. The owner asked for a public
institution page as the first step of a trust registry. It must show only data that is already public and must not create a
new way to learn which institutions exist. No new signed data, no new roles, no chain.

Today `/i/:slug/keys.json` is an API route at the site root (`registerPublicKeys` in `apps/api/src/public-lookups.ts`),
proxied by a Next.js rewrite in `apps/web/next.config.mjs`. It returns every key of any existing institution (ACTIVE or
SUSPENDED), 404 for an unknown or malformed slug, `Cache-Control: no-store`, rate limited per hashed IP in the `keys-ip`
family with the verify defaults, failing open to the per-process limiter when the counters are unreachable.

## Decisions
D1. **Paths.** `/i/:slug` is a server-rendered Next.js page (`apps/web/src/app/i/[slug]/page.tsx`). `/i/:slug/keys.json`
stays exactly as it is (API route, same rewrite, same body). The two never collide because the page matches two segments and
keys.json three. Rule for igaro-web: no other route under `app/i/[slug]/` (no nested segment, no catch-all, no
`keys.json` route handler), so the rewrite keeps serving keys.json; a test proves `/i/:slug/keys.json` still returns the
API body after the page is added.

D2. **Data source: one new public JSON endpoint**, `GET /api/v1/issuers/:slug`, not a path under `/api/v1/institutions`.
`/institutions/*` is the Platform Admin namespace (`:id` there is a UUID, routes require a PA session), and mixing a
public slug route into it invites an auth or routing mistake. "Issuer" matches the "About this issuer" wording. The web page
calls only this endpoint (one request, one rate-limit unit); it does not also fetch keys.json.

D3. **Same source as keys.json.** igaro-api extracts the existing keys.json lookup into one function (slug check, `withLookup`
on `app.institution_slug`, then `app.institution_id`, explicit column list, oldest first) and both routes call it. The
`keys` array in the new response is byte-for-byte the array keys.json returns for the same slug at the same moment. No
migration: the existing narrow lookup policy already covers the institution row, and `name`, `status` and `created_at` are
read by explicit column list (never `*`).

D4. **Fields, and nothing else.** `institution: {name, slug, status, onIgaroSince}`, `keys` (as keys.json), and
`links: {page, keys}`. `onIgaroSince` is the UTC calendar date of `institutions.created_at` (`YYYY-MM-DD`), a date only
because nothing on the page needs the time. Not returned and not shown: id, suspension reason, suspension or reactivation
dates, rename history, counts of any kind, admins, invites, holders, credential types, branding (logo, colours, card title),
`activeKid` as a separate field, or anything from the audit log. The name is the current name (ADR 0072).

D5. **404 rule: identical to keys.json.** The 404 predicate is the shared lookup of D3: a slug that fails the slug format, or
that matches no row, gives `404 {"error":{"code":"NOT_FOUND","message":"Not found"}}` on both routes. "Never active" needs no
separate rule: an institution is created ACTIVE with an ACTIVE key in one transaction (status enum is ACTIVE/SUSPENDED only),
so every existing slug has always been active and keys.json already publishes it. For every slug, `GET /api/v1/issuers/:slug`
is 404 exactly when `GET /i/:slug/keys.json` is 404; a SUSPENDED institution is 200 on both (verifiers still need its keys,
ADR 0023). If a future status such as "pending" is added, it must be excluded from both routes in the shared function, never
from one.

D6. **Caching: `no-store`, as keys.json.** Key status (COMPROMISED) and institution status (SUSPENDED) must reach verifiers at
once, which is why ADR 0023 chose `no-store`. The new endpoint and the page both send `Cache-Control: no-store` (web adds
`/i/:path*` to the `no-store` header list next to `/v/` and `/h/`). A CDN cache is a separate, deliberate decision later.

D7. **Rate limits: shared with keys.json.** The new endpoint consumes from the same `keys-ip` counter (same key = family +
hashed IP, same `RATE_LIMIT_VERIFY_*` defaults, same 60 s window), so the page and keys.json together get one budget per
visitor and the page is not a way around the keys.json limit. Fail mode as ADR 0040 for public reads: open to the per-process
limiter. Over the limit: 429 `RATE_LIMITED` with `Retry-After`. The page's server-side fetch forwards the visitor's address in
`X-Forwarded-For` exactly as `/v/:token` does (`visitorIp` with `WEB_TRUST_PROXY_HOPS`), so the bucket is the visitor's, not
the web server's; the fetch sends no cookie and no session, and the result is the same signed in or not.

D8. **Logging.** Not a verification check: no `verification_logs` row (as keys.json and the holder view, ADR 0023). The access
log carries `ipHash` only (ADR 0003); the slug is public and may appear in the path. No raw IP, cookie or token is logged; no
new log event, ops alert or audit entry is added.

D9. **Page content (fixed English copy, never themed).** The page uses the iGARO header and footer, brand v1.0, light and dark,
and no institution theming at all (no logo, colours or fonts: ADR 0052 R5 extended to the trust facts). It shows:
- the institution name (rendered as text inside a `<bdi>` so a right-to-left or odd name cannot reorder the surrounding copy);
- "On iGARO since <date>" (UTC date, formatted on the server so it cannot shift with the reader's time zone);
- a status badge in the fixed status colours: ACTIVE "Active" with "Credentials from this institution are checked against
  the keys below."; SUSPENDED "Suspended" with "This institution's account is suspended. Credentials it issued earlier still
  check out, but the verification page shows them as Valid, with warning. It cannot issue new credentials while suspended."
  (no reason, no date);
- "Signing keys": one row (a card below 640 px) per key, newest first, with kid (monospace, wraps), status badge
  (ACTIVE "In use", RETIRED "Retired: credentials it signed still verify", COMPROMISED "Compromised: credentials signed with
  this key fail verification"), created date and retired date (or "-"); public key values are not shown on the page;
- a link "Public keys (keys.json)" to `/i/:slug/keys.json` and one line on the open-source verifier, as on `/v/:token`;
- a short neutral line: "iGARO lists institutions that the platform operator has registered. This page shows facts about the
  issuer, not about any single credential: scan or open a credential's link to check it." (Exact wording of any stronger
  vetting claim is an open question for the owner.)
Unknown slug: the site's normal not-found page with HTTP 404 (the same page for malformed and unknown slugs). 429: a "Too many
requests, try again in N seconds" message with status 429. API 5xx or unreachable: a "temporarily unavailable" message with
status 503, never the not-found page. The page keeps the site-wide `X-Robots-Tag: noindex, nofollow` (unchanged; open question).

D10. **"About this issuer" link on `/v/:token`.** Every result that carries an institution (VERIFIED, VALID_WITH_WARNING,
SUSPENDED, REVOKED, SUPERSEDED, EXPIRED, including erased credentials) shows a plain link "About this issuer" to
`/i/<slug>`, next to the issuer name, outside any themed area, only when `isSafeSlug(slug)`. NOT_FOUND and VERIFICATION_FAILED
carry `institution: null` by design (ADR 0022: a failed check reveals nothing from the row), so they show no link; this is the
reading of "every verification result" taken here. The link is a plain `href`: `/v/:token` makes no extra API call and its p95
budget is unchanged.

D11. **Who builds what (T-115).** igaro-api first: shared lookup function, `GET /api/v1/issuers/:slug`, shared `keys-ip`
limiter, tests. Then igaro-web: page, `no-store` header entry, the `/v/:token` link, tests. igaro-platform: nothing (no
migration, no grant change). igaro-crypto-core: nothing (no signed or hashed data; the CLI is untouched). igaro-qa: the
404-parity and response-allowlist checks join the existing public-endpoint suites. igaro-security-reviewer gates the PR
against D4-D8.

## Consequences
- Verifiers get a human-readable view of the issuer and its key history; key compromise becomes visible without reading JSON.
- No new disclosure: every field is already public via `/v/:token` (name, slug) or keys.json (keys, dates); `onIgaroSince` is
  at most the first key's `createdAt` rounded to a day. Status SUSPENDED was already implied by VALID_WITH_WARNING.
- One more public route sharing the keys.json budget; a heavy keys.json user sees the page throttled too (intended).
- The response is a display contract, not signed or hashed data, so it is not frozen for Phase 1; additive changes only.
- Phase 1/2 (not built): a fuller trust registry (accreditation, vetting evidence, contact data, a signed registry list,
  anchoring of key events) is out of MVP scope; it can extend this endpoint additively.

## Amendment (T-115, recommended option taken under the owner's standing permission)
- A1. Next.js server components cannot set their own HTTP status, and D1 forbids a route handler under `app/i/[slug]`. The 429 and 503 states render the specified messages with HTTP 200 (404 is real). Left for a later proxy-level change; no data is exposed by this.
- A2. Anyone who guesses a slug can now read the institution's name and ACTIVE/SUSPENDED status (previously only existence). Accepted as in D4; to be reflected in the T-117 DPIA.
