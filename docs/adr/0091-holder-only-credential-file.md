# ADR 0091: Only the holder downloads credential.json

Status: Accepted (owner decision 8 of 2026-12-26; recommended option taken under the owner's standing permission).
Supersedes ADR 0022 item 7 and closes the open question in ADR 0074 ("Owner to confirm `credential.json` exposing the full
payload (incl. salt) to token holders is intended"). Amends ADR 0069 D4 and ADR 0090 (erased credentials) and ADR 0032 (download links).

## Context
ADR 0022 item 7 served `{payload, dataHash, signature, kid, publicKeysUrl}` at `GET /verify/:verificationToken/credential.json`,
so anyone with the QR code (the verification token) got the full signed payload: external ID, every attribute, the photo hash
and the 256-bit salt, whatever the institution's `publicFields` said. ADR 0022 accepted that for the MVP and said to revisit it
before the pilot (alternative: require the holder token). The owner has now decided: only the holder downloads the file; a scan
gives the public result and nothing more. The white paper text on this point is overruled.

## Decisions
1. **The public route is removed completely.** `GET /verify/:verificationToken/credential.json` is not registered. It answers the
   same plain `404 NOT_FOUND` as any unknown path: no redirect, no hint where the file moved, no flag or setting to turn it back on.
2. **New route `GET /holder/:holderToken/credential.json`.** Body `{payload, dataHash, signature, kid, publicKeysUrl, erased}`,
   unchanged from before and served exactly as stored (a tampered row is still served, so `igaro-verify` detects it). Lookup by
   SHA-256 of the holder token through the existing `app.holder_token_hash` policy (same as the holder view and card downloads).
   Same per-IP limit and the same miss counter (only misses count, keyed by the token hash). One uniform 404 for an unknown,
   malformed or draft token, an erased credential, and a verification token, id or credential number used as the holder token.
   `Cache-Control: no-store` and `Referrer-Policy: no-referrer`; the token is never logged. Served for every non-draft, non-erased
   status (ACTIVE, SUSPENDED, REVOKED, SUPERSEDED, expired). Not an integrity or status check: that stays in `igaro-verify` and `/verify`.
3. **Erased credentials.** The holder route answers the uniform 404 for an erased credential, like the holder view (ADR 0069 D4);
   so `erased` in the body is always `false` and is kept only so the shape does not change. The tombstone is no longer served over
   HTTP: a holder keeps the original file taken before the erasure, and the institution export carries the tombstone as
   `credentialJson` with `erased: true` (unchanged). This amends ADR 0069 D4 and the sentence in ADR 0090 that says `credential.json`
   returns the tombstone.
4. **Holder view.** `GET /holder/:token` returns `credentials[0].links.credentialJson = /api/v1/holder/<holderToken>/credential.json`.
   The web downloads it through a same-origin route built from the validated page token, like the card proxy (ADR 0032).
5. **Audit of every other public answer.** Checked and covered by tests with `publicFields` empty: `GET /verify/:token` carries only
   the full name (the name is always shown), type, dates and proof summary; no ID number, attribute value, salt, data hash,
   signature, holder token, credential number or internal id. One leak was found and fixed: `attributeLabels` named the type's
   attributes even when `attributes` was not public; it is now `{}` unless `attributes` is public. `/i/:slug`, `/issuers/:slug`
   and `keys.json` carry institution facts and public keys only (unchanged). The photo is served only when `photo` is public,
   from a content-addressed key rebuilt from the signed hash (ADR 0022). The web page data and link previews are covered by the
   web tests of the same task.
6. **No change** to the file format, canonical bytes, the verify CLI or golden tests. The CLI reads a local file or any URL the
   user gives it; its documentation and examples now name the holder address only as an example of a saved file.
7. **Docs.** `docs/api.md`, threat model row 30, `docs/dpia.md` (portability) and `docs/architecture.md` (white paper overruled).

## Consequences
- A verifier who is not given the file cannot run an offline check; the holder shares the file with people they trust. The verify
  page says so in plain words and keeps the public keys link.
- Anyone who has the holder link can still get the whole file (it is the holder's secret, ADR 0002). A leaked link is closed by
  reissuing the credential (new holder token). Residual, accepted.
- Tests that used the public address now read the file through the holder token or the database.

## Acceptance
- With `publicFields` empty, a scan of a credential with an ID number and attributes yields none of those values in the API answer.
- The old address is 404 for active, suspended, revoked, superseded, expired and erased credentials.
- The holder link serves a file that verifies with `igaro-verify` (exit 0); a holder token never returns another credential;
  cross-tenant isolation; no token in logs, including the new route; the T-138 route list still passes.
