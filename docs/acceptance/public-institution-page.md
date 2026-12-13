# Public institution page acceptance (T-114 decision, T-115 build; ADR 0073)

Traceability to white paper section 15: "Scanning the QR code shows VERIFIED, signed by the institution" (P1, P10-P13);
"The open-source verifier checks a downloaded credential's signature without calling iGARO" (P2, P14: keys.json unchanged
and linked); "Institution A cannot read or change Institution B's data" (P5, P6: only already-public fields, no tenant data);
"Verification responds in under 300 ms for 95% of requests, and verification URLs cannot practically be guessed" (P13: no
extra call on `/v/:token`; P3: no enumeration beyond keys.json); "No private key, salt or token appears in any log" (P9).
Build split: P1-P9 igaro-api (endpoint), P10-P18 igaro-web (page and link); igaro-qa adds P3 and P5 to the public-endpoint
suites; igaro-security-reviewer checks every item before T-115 is done.

## Endpoint `GET /api/v1/issuers/:slug` (igaro-api)
- P1. Given an ACTIVE institution with slug `tolmo` and one ACTIVE key, when anyone without a session calls
  `GET /api/v1/issuers/tolmo`, then 200 with `Cache-Control: no-store` and `institution` `{name, slug:"tolmo",
  status:"ACTIVE", onIgaroSince}` where `onIgaroSince` is the UTC `YYYY-MM-DD` of its creation, and `links` is
  `{page:"/i/tolmo", keys:"/i/tolmo/keys.json"}`.
- P2. Given an institution with an ACTIVE, a RETIRED and a COMPROMISED key, when both routes are called, then the `keys`
  array of `/api/v1/issuers/:slug` deep-equals the `keys` array of `/i/:slug/keys.json` (same order, oldest first, same
  `createdAt`/`retiredAt` strings), and keys.json's own response body is byte-identical to before T-115.
- P3. Given a set of slugs (existing ACTIVE, existing SUSPENDED, unknown well-formed, upper-case, too short, too long, leading
  hyphen, `..`, percent-encoded), when each is requested on both routes, then for every slug both are 404 or both are 200,
  and every 404 has the same body `{"error":{"code":"NOT_FOUND","message":"Not found"}}` on both routes.
- P4. Given an institution that a Platform Admin suspended with a reason, when its slug is requested, then 200 with
  `status:"SUSPENDED"`, and the body contains neither the reason text nor any suspension or reactivation date.
- P5. Given any institution with admins, holders, credentials, types, a logo and a rename, when its slug is requested, then
  the top-level keys are exactly `institution`, `keys`, `links`; `institution` has exactly `name, slug, status,
  onIgaroSince`; each key has exactly `kid, alg, publicKey, status, createdAt, retiredAt`; the raw body contains no UUID, no
  email, no admin, holder or credential data, no count, no colour or logo key, no previous name and no `encrypted_private_key`
  material.
- P6. Given a session cookie of Institution A's admin (or a Platform Admin), when they request Institution B's slug, then the
  response is byte-identical to the anonymous response (cookies change nothing, and no tenant context leaks in).
- P7. Given the per-IP limit N, when one IP makes N requests split between `/api/v1/issuers/:slug` and `/i/:slug/keys.json`,
  then request N+1 to either route is 429 `RATE_LIMITED` with `Retry-After`; another IP is unaffected; with the counters
  table unreachable both routes still answer under the per-process limiter.
- P8. Given a verification count before and after 20 issuer requests, then `verification_logs`, `audit_logs` and the ops-alert
  queue are unchanged.
- P9. Given the API log output of P1-P8, then no raw client IP appears (only `ipHash`), and no cookie, token, private key or
  salt appears.

## Page `/i/:slug` (igaro-web)
- P10. Given an ACTIVE institution, when `/i/tolmo` is opened without login, then it shows the name, "On iGARO since" with the
  UTC date, an "Active" badge with its explanation, a "Signing keys" list with kid, status, created and retired, a link
  "Public keys (keys.json)" to `/i/tolmo/keys.json`, the verifier line, and the response has `Cache-Control: no-store`.
- P11. Given a SUSPENDED institution, then the page shows a "Suspended" badge in the fixed status colour and the text
  explaining that its earlier credentials show as "Valid, with warning" and it cannot issue new ones; no reason or date.
- P12. Given a COMPROMISED key, then its row shows "Compromised: credentials signed with this key fail verification" with the
  failure status colour; a RETIRED key shows "Retired: credentials it signed still verify"; keys are listed newest first.
- P13. Given an institution with custom theme colours, fonts and logo, when its page is rendered in light and dark mode, then
  none of its colours, fonts or logo appear anywhere on the page (iGARO brand v1.0 only), and the name is inside `<bdi>`.
- P14. Given the page has been added, when `/i/tolmo/keys.json` is requested through the web origin, then it still returns
  the API's JSON body (the rewrite is not shadowed), and no route exists under `app/i/[slug]/` other than `page.tsx`
  (and optional `not-found.tsx`/`loading.tsx`).
- P15. Given an unknown slug and a malformed slug, when each page is opened, then both return HTTP 404 with the same
  not-found page; given the API answers 429, the page returns 429 with the wait time; given the API is down or 5xx, the page
  returns 503 "temporarily unavailable", never the not-found page.
- P16. Given the page's server-side fetch, then it calls only `/api/v1/issuers/:slug`, sends no cookie, and forwards the
  visitor's IP in `X-Forwarded-For` the same way `/v/:token` does (two visitors with different IPs get separate buckets).
- P17. Given a 375 px wide viewport, when the page is rendered with three keys and a 120-character name, then there is no
  sideways page scroll, keys render as cards, kids wrap, and links have tap targets of at least 44 px; in both themes.

## "About this issuer" on `/v/:token` (igaro-web)
- P18. Given a credential in each of the states VERIFIED, VALID_WITH_WARNING, SUSPENDED, REVOKED, SUPERSEDED, EXPIRED and an
  erased REVOKED credential, when `/v/:token` is opened, then an "About this issuer" link to `/i/<slug>` is shown, outside
  any themed area, and no additional API request is made by the page; given NOT_FOUND or VERIFICATION_FAILED (institution
  `null`), then no issuer link is shown; given an unsafe slug value, then no link is rendered. 375 px test included.
