# REST API contract, /api/v1

Conventions: JSON; session via httpOnly Secure cookie; mutating requests require CSRF header. Tenant endpoints derive institution from the session; foreign or unknown ids return 404. Errors: `{ "error": { "code", "message" } }`. Roles: PA = Platform Admin, IA = Institution Admin. Lists paginate with `?cursor=&limit=`.

## Auth
| Method Path | Who | Notes |
|---|---|---|
| POST /auth/login | anyone | email+password; rate limited; sets cookie |
| POST /auth/logout | any | |
| GET /auth/me | any | user, role, institution |
| POST /auth/invites/accept | invitee | token + new password |
| POST /auth/password-reset | anyone | two modes: `{email}` request (always 202), `{token,password}` confirm; confirm deletes ALL of the user's sessions |
| POST /auth/sessions/revoke-all | IA | "Sign out everywhere": body `{password}` (re-entry; 400 `PASSWORD_REQUIRED`, 403 `PASSWORD_INVALID`, 429 per-user limit 10/h). Deletes all of the caller's own sessions including the current one, clears the cookie, audited as `sessions.revoked_all` (metadata `{count, targetUserId}`). 200 `{revoked}` |
| POST /users/:id/sessions/revoke | PA | ends all sessions of an institution admin by user id; unknown id, non-admin or platform user target: 404. Audited as `sessions.revoked_by_platform` on the target institution's chain (actor = platform user; metadata `{count, targetUserId}`). 200 `{revoked}` |

## Institutions (PA)
| GET /institutions | list; `?limit` (1-200, default 50) and `?cursor`; returns `{items:[{id,name,slug,status,createdAt,updatedAt,activeKid}], nextCursor}` (ordered by creation; `nextCursor` null on the last page) |
| POST /institutions | create `{name, slug, adminEmail}` in one transaction: institution, ACTIVE Ed25519 key (private key wrapped under the master key), first-admin invite; invite mail is enqueued after commit. 201 `{institution, inviteQueued}`. Slug: 3-40 chars `[a-z0-9-]`, no leading/trailing hyphen (400 `INVALID_SLUG`); duplicate slug 409 `SLUG_TAKEN`; admin email already registered 409 `EMAIL_IN_USE`; no master key configured 503 `KEY_CUSTODY_UNAVAILABLE` |
| PATCH /institutions/:id/status | `{status: ACTIVE|SUSPENDED, reason}`; `reason` required (1-500 chars) for SUSPENDED (400 `REASON_REQUIRED`). Idempotent. Returns the institution. Unknown or malformed id 404 |
All three: Platform Admin only (401 unauthenticated, 403 Institution Admin); PATCH/POST need the CSRF header like every authenticated mutation.

## Own institution (IA)
| GET /institution | own profile: `{id, name, slug, status, cardTitle, primaryColor, secondaryColor, publicFields, hasLogo, updatedAt}`. Never returns the logo key or any URL (private bucket) |
| PATCH /institution | any non-empty subset of `{cardTitle, primaryColor, secondaryColor, publicFields}`; returns the profile. `cardTitle`: 1-100 chars, no control characters, or `null` to clear (400 `INVALID_CARD_TITLE`). Colours: exactly `#rrggbb` (400 `INVALID_COLOR`), stored lower-case. `publicFields`: array drawn from `photo`, `idNumber`, `attributes` (name and status always show and are not configurable); duplicates collapse, stored in that canonical order, `[]` clears (400 `INVALID_PUBLIC_FIELDS`). Any other property, including `id`, `institutionId`, `name`, `slug`, `status`, `logoKey`: 400 `UNKNOWN_PROPERTY`, nothing written. Empty body: 400 |
| POST /institution/logo | `multipart/form-data` with exactly one file part named `file` and no text fields. PNG or JPEG decided from magic bytes (client content-type and file name ignored): 415 `UNSUPPORTED_IMAGE_TYPE` otherwise; damaged structure or empty file 400; over `LOGO_MAX_BYTES` (default 1 MB) 413 `PAYLOAD_TOO_LARGE`; not multipart 415. Metadata (EXIF, XMP, text chunks, comments) is stripped before storing. Stored in the private bucket under `institutions/<institutionId>/logo/<random uuid>.<png|jpg>`; the previous logo object is deleted. Returns the profile (`hasLogo: true`). Storage not configured or failing: 503 `STORAGE_UNAVAILABLE` and the logo is unchanged |
| GET /institution/keys | `{items}`: kid, algorithm, publicKey, status, createdAt, retiredAt. Never private key material |
| POST /institution/keys/rotate | body `{password}` (re-entry; 400 `PASSWORD_REQUIRED`, 403 `PASSWORD_INVALID`, 429 per-institution limit, 409 `INSTITUTION_SUSPENDED`), audited as `key.rotated`. 201 `{active, retiredKid}`: new ACTIVE key, previous ACTIVE becomes RETIRED, one transaction. 503 `KEY_CUSTODY_UNAVAILABLE` without master key |
| POST /institution/keys/:kid/compromise | body `{reason, password}` (reason required, 400 `REASON_REQUIRED`; password re-entry as for rotate; audited as `key.compromised` with kid and reason, never logged). Marks the key COMPROMISED (terminal, idempotent); if it was ACTIVE a replacement ACTIVE key is created in the same transaction. Returns `{key, replacement, previous}`. Unknown or other-tenant kid: 404 |
GET/PATCH/logo: Institution Admin only (401 unauthenticated, 403 Platform Admin); PATCH and POST need the CSRF header. The institution is always the session's; ids or tenant hints in the body, query or headers are ignored or rejected.

## Branding studio (IA) - ADR 0052 (T-075..T-078)
Institution Admin only (401 unauthenticated, 403 Platform Admin); mutating routes need the CSRF header; all responses `Cache-Control: no-store`. The institution is always the session's: another tenant's design, asset or preview id, an unknown id and a malformed id give the same `404 NOT_FOUND`. Unknown body or query properties: 400 `UNKNOWN_PROPERTY`. Validation errors may carry `error.details: [{path, code}]` (additive to the error envelope). Every mutation writes one audit entry (ADR 0052 "Audit actions"). Theme PATCH, publish and revert: 409 `INSTITUTION_SUSPENDED` for a suspended institution; 429 `RATE_LIMITED` + `Retry-After` over 30/h. Nothing here changes a signed payload, a verification token or QR content.

Theme view: `{primaryColor, secondaryColor, accentColor, textColor, backgroundColor, headingFont, bodyFont, hasLogo, hasLogoDark, logoAssetId, logoDarkAssetId, updatedAt, warnings:[{code, fields, ratio}]}`. Colours `#rrggbb` lower-case; fonts from `montserrat, inter, roboto, lato, open-sans, poppins, noto-sans, merriweather, playfair-display, amiri`.

Design view: `{id, kind, credentialTypeId, version, status: DRAFT|PUBLISHED|ARCHIVED, revision, template, templateSha256, createdBy, createdAt, updatedAt, publishedBy, publishedAt, archivedAt, warnings:[{path, code}]}`; list items omit `template`. `template` is `igaro.card-design.v1` (byte-level format in ADR 0052 (b)); `templateSha256` is lowercase hex SHA-256 of its JCS bytes.

Asset view: `{id, purpose: LOGO|LOGO_DARK|BACKGROUND, canvas, sourceType: PNG|JPEG|WEBP|SVG|PDF, status: PROCESSING|READY|REJECTED, rejectionCode, originalFilename, widthPx, heightPx, sha256, createdAt, processedAt, url?}`. `url` (signed GET of the processed PNG, 300 s) only on single-asset responses when READY. Never a storage key, never the original file.

| Route | Behaviour |
|---|---|
| GET /institution/theme | theme view |
| PATCH /institution/theme | non-empty subset of `{primaryColor, secondaryColor, accentColor, textColor, backgroundColor, headingFont, bodyFont, logoAssetId, logoDarkAssetId}`. 400 `INVALID_COLOR`, `UNKNOWN_FONT`, `LOW_CONTRAST` (`textColor` on `backgroundColor` under 4.5:1); logo ids must be READY assets of purpose `LOGO` / `LOGO_DARK` (404 unknown/foreign, 409 `ASSET_NOT_READY`, 400 `ASSET_PURPOSE_MISMATCH`), `null` clears; 409 `THEME_BREAKS_DESIGN` (+details) if a PUBLISHED design would fail publish rules. 200 theme view (non-text contrast `warnings`). A change to colours, fonts or logos enqueues a re-render of the institution's ACTIVE cards. Audit `theme.updated` |
| POST /institution/design-assets | `?purpose=LOGO|LOGO_DARK|BACKGROUND` and, for BACKGROUND, `&canvas=CR80_LANDSCAPE|CR80_PORTRAIT|A4_LANDSCAPE|A4_PORTRAIT` (400 `INVALID_PURPOSE`, `CANVAS_REQUIRED`). `multipart/form-data`, exactly one file part `file`, no text fields. Type from magic bytes only: PNG, JPEG, WebP, SVG; PDF only for BACKGROUND; otherwise 415 `UNSUPPORTED_DESIGN_FILE` ("Export your design as PDF or PNG"). Over 10 MB 413 `PAYLOAD_TOO_LARGE`; raster header over 6000 px per side or 36 MP 400 `IMAGE_TOO_LARGE`; empty or damaged 400; not multipart 415; 409 `TOO_MANY_ASSETS` (100 kept) or `TOO_MANY_PENDING` (5 processing); 429 over 30/h; 503 `STORAGE_UNAVAILABLE` / `QUEUE_UNAVAILABLE`. 202 asset view with `status: PROCESSING`. Audit `design_asset.uploaded` |
| GET /institution/design-assets | `?purpose`, `?status`, `?limit` (1-200, default 50), `?cursor`; `{items, nextCursor}` newest first |
| GET /institution/design-assets/:id | asset view (poll until READY or REJECTED) |
| DELETE /institution/design-assets/:id | 204; 409 `ASSET_IN_USE` when the theme, a DRAFT or a PUBLISHED design uses it. Objects removed after commit. Audit `design_asset.deleted` |
| GET /institution/card-designs/built-ins | `{items:[{id, kind, canvas, name, template}]}`: `id-classic` (default ID_CARD), `id-band`, `id-portrait`, `cert-classic` (default CERTIFICATE), `cert-modern`, `cert-portrait` |
| GET /institution/card-designs | `?kind`, `?credentialTypeId`, `?status`, `?limit`, `?cursor`; `{items, nextCursor}` newest first |
| GET /institution/card-designs/effective | `?kind` (required) and `?credentialTypeId`; the design a credential of that scope renders with now: `{source: TYPE|KIND|BUILT_IN, design?, builtInId?, template}` |
| GET /institution/card-designs/:id | design view |
| POST /institution/card-designs | `{kind, credentialTypeId?, from: {builtIn: id} \| {designId} \| {template}}` -> 201 DRAFT (version = slot max + 1). 404 unknown/foreign type or design; 400 `KIND_MISMATCH` (type or source of another kind), `INVALID_TEMPLATE` (+details); 409 `DRAFT_EXISTS` (+ the draft id). Audit `card_design.created` |
| PUT /institution/card-designs/:id | `{template, expectedRevision}` replaces a DRAFT's template. 409 `DESIGN_NOT_DRAFT`, `REVISION_CONFLICT`; 400 `INVALID_TEMPLATE` (+details). 200 design view; publish-rule failures returned as `warnings`. Audit `card_design.updated` |
| DELETE /institution/card-designs/:id | discard a DRAFT, 204; 409 `DESIGN_NOT_DRAFT`. Audit `card_design.discarded` |
| POST /institution/card-designs/:id/publish | `{expectedRevision}`. DRAFT -> PUBLISHED, the slot's previous PUBLISHED -> ARCHIVED, one transaction. 409 `DESIGN_NOT_DRAFT`, `REVISION_CONFLICT`, `DESIGN_NOT_PUBLISHABLE` (+details: `QR_TOO_SMALL`, `QR_OVERLAP`, `QR_TOO_CLOSE_TO_EDGE`, `QR_LOW_CONTRAST`, `NOTICE_NOT_WITH_QR`, `NOTICE_COVERED`, `REQUIRED_ELEMENT_MISSING`, `FONT_TOO_SMALL`, `LOW_CONTRAST`). 200 `{design, archivedDesignId, rerenderQueued}`; re-render of the scope's ACTIVE cards is queued after commit (a queue failure is logged and does not fail the publish). Audit `card_design.published` |
| POST /institution/card-designs/revert | `{kind, credentialTypeId?}`: archives the slot's PUBLISHED design so it falls back to the kind design or the built-in default. 200 `{reverted: boolean, archivedDesignId, rerenderQueued}` (idempotent). Audit `card_design.reverted` when something changed |
| POST /institution/card-designs/preview | `{kind, credentialTypeId?, template}`; the template must pass save validation (400 otherwise). Renders with fixed sample data and a "SAMPLE - NOT VALID" watermark, never real holder data. 202 `{previewId}`; 429 over 60/h or 3 pending |
| GET /institution/card-designs/previews/:previewId | `{status: PENDING|READY|FAILED, warnings, front?, back?}`; `front`/`back` are signed GET URLs valid 60 s when READY. Previews expire after 1 hour (then 404) |

Public responses gain theme fields (additive): `institution` in `GET /verify/:token` and `GET /holder/:holderToken` adds `{accentColor, textColor, backgroundColor, headingFont, bodyFont}` (still `null` for NOT_FOUND and VERIFICATION_FAILED). The result banner and status badges are never themed. `POST /credentials/:id/reinstate` now also enqueues a card render after commit.

## Holders (IA)
Institution Admin only (401 unauthenticated, 403 Platform Admin); mutating routes need the CSRF header. The institution is always the session's. Another tenant's holder id, an unknown id and a malformed id are all 404 `NOT_FOUND` with the same body. Responses are `Cache-Control: no-store`.
Holder view: `{id, fullName, externalId, email, hasPhoto, photoSha256, credentialCount, createdAt, updatedAt, photoUrl?}`. The storage key is never returned. `photoSha256` is the SHA-256 (hex) of the stored, metadata-stripped photo bytes. `photoUrl` is a signed GET URL valid 300 s, present only on single-holder responses (GET/PATCH/photo) when the holder has a photo and storage is configured.

| Route | Behaviour |
|---|---|
| GET /holders | `?q=` (case-insensitive substring of name, external id or email; max 100 chars; `%` and `_` are literal), `?limit=` (1-200, default 50), `?offset=`. Returns `{items, total, limit, offset}` newest first. Other query parameters: 400 `UNKNOWN_PROPERTY` |
| POST /holders | `{fullName, externalId?, email?}` -> 201 holder. `fullName` required, 1-200 chars, trimmed (400 `INVALID_FULL_NAME`). `externalId` 1-100 chars or `null` (400 `INVALID_EXTERNAL_ID`), unique per institution (409 `DUPLICATE_EXTERNAL_ID`). `email` valid address, trimmed and lower-cased, or `null` (400 `INVALID_EMAIL`). Any other property (`institutionId`, `id`, `photoKey`, ...): 400 `UNKNOWN_PROPERTY` |
| GET /holders/:id | holder with `photoUrl` |
| PATCH /holders/:id | non-empty subset of `{fullName, externalId, email}`; same validation; `null` clears `externalId` and `email`; empty body 400 |
| DELETE /holders/:id | 204. 409 `HOLDER_HAS_CREDENTIALS` when the holder has any credential in any status (credentials are never deleted). The photo object is removed after the delete |
| POST /holders/:id/photo | `multipart/form-data`, exactly one file part named `file`, no text fields. Same rules as the logo: type from magic bytes (415 `UNSUPPORTED_IMAGE_TYPE`); damaged file, bad PNG CRC, dimensions over 10 000 px per side or 40 MP, or empty: 400; over `PHOTO_MAX_BYTES` (default 2 MB): 413; not multipart: 415. Metadata is stripped and trailing data cut (see Image handling), the SHA-256 of the stored bytes is saved as `photoSha256`, the object goes to the private bucket under `institutions/<institutionId>/holders/<holderId>/photo/<random uuid>.<png or jpg>`, and a previous photo object is deleted. Returns the holder. The holder is checked first (404 before the body is read). Storage not configured or failing: 503 `STORAGE_UNAVAILABLE`, photo unchanged |

Image handling (logo and photo): PNG keeps only IHDR, PLTE, tRNS, IDAT, IEND, gAMA, sRGB; other ancillary chunks are dropped, an unknown critical chunk is rejected, every CRC is verified, IDAT must be contiguous, bytes after IEND are cut. JPEG: EXIF/XMP/other APPn and comments are dropped everywhere (including between scans), JFIF is reduced to its 16-byte header (no thumbnail), ICC and Adobe segments are kept, a frame header and at least one scan are required, and everything after EOI is cut. See ADR 0010.

## Credential types (IA)
Institution Admin only; other tenants' ids are 404. Response shape: `{id, code, name, kind, attributes[{key,label,type: string|date|number,required}], defaultValidityDays, credentialCount, createdAt, updatedAt}`.
| GET /credential-types | `{items}` of the session institution's types |
| GET /credential-types/templates | built-in `STUDENT_ID` and `CERTIFICATE` templates |
| POST /credential-types | `{code, name, kind: ID_CARD|CERTIFICATE, attributes, defaultValidityDays}`, or `{template, ...overrides}`. `code` is `^[A-Z][A-Z0-9_]{1,39}$`, unique per institution (409 `DUPLICATE_TYPE_CODE`); attribute keys are camelCase `^[a-z][A-Za-z0-9]{0,49}$`, unique, at most 30, Object.prototype names reserved. 201 |
| GET /credential-types/:id | one type |
| PATCH /credential-types/:id | `name`, `attributes`, `defaultValidityDays` only; `code` and `kind` are immutable (400) |
| DELETE /credential-types/:id | 204; 409 `TYPE_HAS_CREDENTIALS` if any credential uses it |

Editing attributes never changes issued credentials: each signed payload carries its own attributes. See ADR 0011.

## Credentials (IA)
| GET /credentials | `?status` (DRAFT, ACTIVE, SUSPENDED, REVOKED, SUPERSEDED, EXPIRED; EXPIRED is computed from ACTIVE past `expiresAt`, and ACTIVE excludes expired), `?type` (type code), `?q` (case-insensitive substring of credential number or holder name, max 100, wildcards literal), `?limit` (1-200, default 50), `?cursor`. Returns `{items:[{id, credentialNumber, status, holder:{id,fullName}, type:{code,name}, issuedAt, expiresAt, supersededBy, createdAt}], nextCursor}` newest first. Bad parameter 400 (`INVALID_STATUS`, `INVALID_TYPE`, `INVALID_SEARCH`, `INVALID_LIMIT`, `INVALID_CURSOR`, `UNKNOWN_PROPERTY`). ADR 0018 |
| POST /credentials | `{holderId, credentialTypeCode, attributes, expiresAt?}` -> 201 signed ACTIVE credential (`id, credentialNumber, payload, dataHash, signature, issuerKeyId, verificationToken, holderToken`; `holderToken` is returned only here). 404 unknown/foreign holder or type; 409 `HOLDER_PHOTO_REQUIRED`, `NO_ACTIVE_KEY`, `INSTITUTION_SUSPENDED`; 503 `KEY_CUSTODY_UNAVAILABLE`. See ADR 0016 |
| GET /credentials/:id | list fields plus `storedStatus, attributes, dataHash, signature, issuerKeyId, anchorStatus, events[{id,type,payload,createdAt}]`. Never returns the verification token, holder token or hash, or the salt (so not the whole payload). Foreign, unknown or malformed id: 404 |
| POST /credentials/:id/suspend | `{reason}` required (400 `REASON_REQUIRED`). 200 `{id, credentialNumber, status, previousStatus}`; 404 unknown/foreign; 409 `INVALID_TRANSITION`. ADR 0017 |
| POST /credentials/:id/reinstate | optional `{reason}`; SUSPENDED -> ACTIVE; 409 otherwise |
| POST /credentials/:id/revoke | `{reason}` required; terminal; ACTIVE only |
| POST /credentials/:id/reissue | `{reason, attributes?, expiresAt?}` (omitted fields inherited); 201 `{credential, previous}`; ACTIVE old -> SUPERSEDED, REVOKED old stays REVOKED and the new one links to it (`ALREADY_REISSUED` 409 on repeat) |
| POST /credentials/import | INSTITUTION_ADMIN. multipart: file `csv` (required) + file `photos` (optional ZIP of `<externalId>.jpg`). `?dryRun=true` -> 200 `{dryRun,totalRows,validRows,errorRows,photos:{provided,matched,unmatched},rows:[{row,ok,holderExists,errors:[{column?,code,message}]}]}`, writes nothing. Otherwise any invalid row -> 422 `IMPORT_VALIDATION_FAILED` (+`preview`), none -> 202 `{batchId,status:'PENDING',totalRows,photos}` and an ids-only `import.batch` job. File errors 400/413 (`CSV_*`, `ZIP_*`, `UNKNOWN_COLUMN`, `PAYLOAD_TOO_LARGE`), 409 `INSTITUTION_SUSPENDED`/`TOO_MANY_ACTIVE_IMPORTS`, 429, 503 `STORAGE_UNAVAILABLE`/`QUEUE_UNAVAILABLE`. ADR 0033 |
| GET /credentials/import/:id | batch progress `{id,filename,status,totalRows,importedRows,errorRows,pendingRows,createdAt,completedAt,errors:[{row,error}]}`; foreign/unknown/malformed id 404 |
| GET /credentials/:id/card.png, card.pdf | INSTITUTION_ADMIN. Only for an ACTIVE, unexpired credential whose stored hash and signature re-verify (core). `302` to a signed URL valid 60 s, `Cache-Control: no-store`. `404 NOT_FOUND` for unknown, foreign, malformed, non-ACTIVE, expired or integrity-failed; `404 CARD_NOT_READY` + `Retry-After` while the worker has not rendered it; `503 STORAGE_UNAVAILABLE` without storage (ADR 0029) |
Illegal transitions return 409. Idempotency-Key header supported on issue.

## Dashboard and audit (IA)
| Route | Behaviour |
|---|---|
| GET /dashboard/stats | `{total, byStatus:{DRAFT,ACTIVE,SUSPENDED,REVOKED,SUPERSEDED,EXPIRED}}`, EXPIRED computed, all keys always present |
| GET /audit-logs | own chain, newest first; `?limit` (1-200, default 50), `?cursor`; `{items:[{id,seq,actorId,action,targetType,targetId,metadata,createdAt,prevHash,entryHash}], nextCursor}`; hashed IP not returned |
| GET /audit-logs/verify-chain | `{valid, entries, head?, brokenAtSeq?, reason?, headsRecorded, signedHeads:{checked,matched,mismatchedDays}}`. Recomputes the chain and checks each signed daily head is still in it; no head rows: `headsRecorded:false`. Head signatures and OTS proofs are not checked here (ADR 0018) |

All IA only, `Cache-Control: no-store`.

## Health and readiness (no session, no rate limit, `Cache-Control: no-store`)
| GET /health | `200 {status:"ok"}`: the process is up (liveness; container healthcheck) |
| GET /ready | `200 {status:"ready", checks:{database, queue}}` or `503 {status:"unavailable", checks}` (readiness; for an external uptime monitor). `database` is `ok` or `fail` (a `SELECT 1` on the API's pool). `queue` is `ok` or `fail` (a read of the pg-boss queue table with the API's enqueue-only login), or `not_configured` when `ACCOUNT_MAIL_QUEUE` is not `pgboss` (not a failure). Each probe is cut off after 2 s and concurrent requests share one probe. The body holds only these fixed words: no host, URL, version, error text or secret. |

Implemented (T-065, ADR 0047): `/ready` is public through the web proxy like `/health`.

## Ops alerts (not an endpoint)
With `OPS_ALERT_EMAIL` set (api and worker), the worker emails that address through its SMTP transport when verification returns VERIFICATION_FAILED, a card fails its integrity check (`GET /credentials/:id/card.*` or `GET /holder/:token/card.*`), or a worker job fails its last retry. The mail holds internal ids only (institution, credential, queue, job), never a token, salt, payload, holder data or IP, and at most one email is sent per credential (per queue when no credential is known) per hour, whatever the kind. A compromised key does not alert (a known condition). Unset = the structured error log line only, as before. The request path never waits for the alert and never fails because of it.

## Public (rate limited per IP and per token)
| GET /verify/:verificationToken | `{result: VERIFIED|VALID_WITH_WARNING|SUSPENDED|REVOKED|SUPERSEDED|EXPIRED|NOT_FOUND|VERIFICATION_FAILED, institution, holder (per publicFields), type, status, issuedAt, expiresAt, supersededBy?, proof:{signedBy, kid, anchorStatus}}` |
| GET /verify/:verificationToken/credential.json | `{payload, dataHash, signature, kid, publicKeysUrl}` for verify-cli |
| GET /i/:slug/keys.json | `{keys:[{kid, alg:"Ed25519", publicKey, status, createdAt, retiredAt}]}` (served at site root path /i/..., not under /api/v1) |
| GET /holder/:holderToken | holder view: card links, credential file (private link) |
| GET /holder/:holderToken/card.png, /card.pdf | token-authenticated card download: 302 to a 60 s signed URL (ADR 0031) |

Rate-limit exceeded: 429 with Retry-After. All limits (login, reset, token, verify, keys.json, holder view, key change, import) are fixed windows kept in Postgres (`rate_limit_counters`, hashed keys) and shared by every API instance (ADR 0040); if the counters are unreachable, auth/import/key-change fail closed with 503 `RATE_LIMIT_UNAVAILABLE` and the public read endpoints fall back to a per-process limit. Unknown tokens always 200 NOT_FOUND-shaped or 404 with identical timing.

Implemented (T-032, ADR 0022): `/verify/:token` answers 200 for every result; unknown, malformed and draft tokens give `{result:"NOT_FOUND"}` with all other fields `null` (so do VERIFICATION_FAILED responses, which reveal nothing from the row). `holder` is `{fullName, idNumber?, attributes?, photoUrl?}` per `publicFields`; `institution` is `{name, slug, cardTitle, primaryColor, secondaryColor}`; `type` is `{code, name, kind}`; `supersededBy` is the new credential's verification token; VALID_WITH_WARNING adds `warning`. `credential.json` is 404 for unknown tokens and carries the full signed payload (not limited by `publicFields`). Both are `Cache-Control: no-store` and share per-IP and per-token limits (defaults 60/120 per 60 s, `RATE_LIMIT_VERIFY_*`).

Implemented (T-033, ADR 0023): `GET /i/:slug/keys.json` returns every key of the institution (ACTIVE, RETIRED, COMPROMISED) with `createdAt` and `retiredAt` (ISO or null), never private material; unknown slug 404. `GET /api/v1/holder/:holderToken` returns `{holder:{fullName}, institution:{name,slug,cardTitle,primaryColor,secondaryColor}, credentials:[{verificationToken, type:{code,name,kind}, status, issuedAt, expiresAt, links:{verify, credentialJson, publicKeys, card}}]}`; the array holds only the credential the token was issued with, `links.card` and `links.cardPdf` are relative paths to the holder card downloads while the credential is ACTIVE and unexpired, else `null` (ADR 0031). Unknown, malformed or draft token: 404 with one uniform body. Both are `Cache-Control: no-store`; per-IP limit uses the verify settings, and the holder route's per-token limit counts misses only.

Implemented (T-042, ADR 0031): `GET /api/v1/holder/:holderToken/card.png` and `/card.pdf` look the credential up by SHA-256 of the holder token and apply the ADR 0029 rules: integrity re-check first (failure: ops alert with ids, uniform 404), then only ACTIVE and unexpired (signed `expiresAt`) credentials; unknown, malformed, draft and every other state are the same `404 NOT_FOUND`. A rendered card answers `302` to a 60 s signed URL (`Cache-Control: no-store`, `Referrer-Policy: no-referrer`); not rendered yet is `404 CARD_NOT_READY` with `Retry-After`; storage failure or no storage is `503 STORAGE_UNAVAILABLE`. Same per-IP limit and per-token miss limit as the holder view.
