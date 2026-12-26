# ADR 0080: Continuity API decisions (T-123)

Status: accepted (recommended option taken under the owner's standing permission; the owner can overrule any item).

Builds ADR 0075 D2, D6, D12 and Q1 in `apps/api` and `apps/worker`, on the objects of ADR 0077 (core), 0078 (database) and 0079
(snapshot job). Decisions the earlier ADRs left open:

1. **Platform keys source (D6).** `GET /.well-known/igaro-platform-keys.json` is built from config, not the database. The API
   already holds the public halves (`AUDIT_HEAD_PUBLIC_KEYS`, ADR 0019); a new optional `AUDIT_HEAD_KEYS_META` (JSON keyed by kid,
   `{status, createdAt, retiredAt}`, strictly validated, kids must be configured keys) supplies the status and dates. A key with no
   entry is ACTIVE with `null` dates (the verify CLI accepts null dates). Marking a key COMPROMISED or RETIRED is therefore a config
   change plus restart, the same operator action as in ADR 0075 D12; no migration. With no key configured the route is 404 (an
   empty list could be mistaken for "no key signed anything"). Rate limit: its own per-hashed-IP counter (`platform-keys-ip`) with the
   keys.json limits; nothing else is stored or logged. The body is the same list the repository copy `continuity/platform-keys.json` holds.
2. **Export mechanism without a migration (D2).** The Platform Admin endpoint writes the audit entry
   `institution.export_requested {exportId}` and queues `institution.export` (ids only). The worker has no table grants for holders
   or credentials (ADR 0079 D9) and must not get any, so it builds the ZIP through two service-authenticated internal API routes
   (`/internal/export/start|page`, the ADR 0034/0035 pattern: shared secret, allowed peers, no proxy headers). Those routes answer only
   for an `(institution, exportId)` pair that has its audit entry, so a leaked secret alone cannot export an institution that nobody
   asked to export. Status and file live in the private bucket under `exports/<institution>/<export>/` (`export.zip`, then
   `status.json` written last), so no table is needed. `igaro_app` has SELECT on all the tables read, so no new grants are needed either.
3. **Export safety rules.** Every line is built from an explicit allow-list in the worker, on top of the API's fixed column lists
   (a field added later never reaches a file by accident). Erased holders are written with every personal field `null` even if the API
   sent data. A photo is included only if its key is under that holder's prefix and its bytes match `photo_sha256`. The FINAL snapshot
   files come only from the prefix the API names for the `final` row (checked to be under `continuity/<institution>/`, with the `.json`
   file's SHA-256 equal to the register row); a DRILL is never selected. Audit lines omit the hashed IP (D2), so the file shows the
   chain links (`prevHash`/`entryHash`) but a recomputation of `entryHash` needs the database. The ZIP is built in memory: limit 1 GiB and
   60 000 entries, above that the job records `EXPORT_TOO_LARGE` and does not retry (a streaming writer is a follow-up if an institution
   is ever that large).
4. **Retention and download.** The ZIP holds personal data, so it expires after 7 days (`expiresAt` in `status.json`; the API reports
   EXPIRED and refuses the download; the next export of that institution purges expired ones). The download is a 300 s signed URL
   returned in the response body only (never logged, audited or in a header), and every download writes `institution.export_downloaded`.
   Requests are limited to 5 per institution per hour and fail closed if the counter store is down. A bucket lifecycle rule on
   `exports/` is recommended on top (docs/deploy/production.md notes).
5. **Q1 (live status after leaving), taken as recommended.** "Left" is not a new column: an institution has left exactly when it has
   its one FINAL row in `continuity_snapshots` (D8; `igaro_app` can read it). `/v/:token` then keeps answering as before, with one extra
   member `institutionLeft: {notice, reason, statusFrozenAt}` (null otherwise, and always null for NOT_FOUND and VERIFICATION_FAILED).
   The result and the verification order are unchanged: integrity and signature first. The web layer (T-124) shows the sentence "no
   longer on iGARO". The institution keeps no institution-suspension warning for this (ADR 0075 D8 says exit is not suspension).
6. **Frozen means frozen, without reading the snapshot file.** The safest simple rule: once the FINAL row exists, the API refuses
   every institution-admin write with 409 `INSTITUTION_LEFT`: issuing and reissue (inside `issueInTransaction`), suspend, reinstate,
   revoke, and everything behind `assertInstitutionActive` (key changes, uploads, branding, bulk and import). So the live row cannot
   drift from the signed snapshot and `/v/:token` needs no storage read or snapshot parse (no latency or availability risk, no 512 MiB
   file on the hot path). Holder erasure (ADR 0069) is deliberately still allowed: it can only revoke, i.e. make a status worse, which
   is the safe direction (the CLI's "later COMPROMISED wins" rule, ADR 0075 D10 step 3). Platform Admin institution suspension is not
   blocked. (Rationale amended by ADR 0089: erasure stays allowed because the holder's right to erasure survives the exit; the frozen
   final list then keeps the earlier status, which is an accepted, documented residual, and live `/verify` says so.)
7. **keys_destroyed as an operator CLI, not a route (D12, ADR 0078 M2).** `apps/api/dist/keys-destroyed-cli.js` (library
   `keys-destroyed.ts`) runs as the API's own login (igaro_app; RLS and append-only audit grants apply) and appends
   `institution.keys_destroyed {kids}` with `actorId: null` under the per-institution audit lock. It trusts nothing from the caller: it
   refuses unless the FINAL row exists and every kid belongs to the institution, is not ACTIVE and has its envelope `NULL`. A repeat
   for already recorded kids writes nothing (checked under the same lock, so concurrent calls write one entry). `--all-destroyed` records
   every destroyed kid that has no entry yet; `deploy/continuity-snapshot.sh destroy-keys` calls the CLI right after the database function
   (`--kids` from the printed list, else `--all-destroyed`), and a failure there is loud and recoverable by repeating `destroy-keys`. No
   HTTP route exists, so no web session can write it. The CLI reads `APP_DATABASE_URL` only and prints kids (public ids), never a URL.
8. **M1 reminder (ADR 0078): the FINAL snapshot must run as `igaro_continuity`.** Nothing in the API changes that. Operators set
   `CONTINUITY_DATABASE_URL` (ADR 0079 D1) before an exit; `docs/continuity.md` and the deploy docs now say so next to the destroy step.
9. **Storage `get`.** The API's `ObjectStorage` gains `get(key, maxBytes)` (SigV4 GET, size-capped, null for 404) for `status.json`.
10. **Cross-tenant answers.** Platform Admin only routes keep the existing convention: another role is 403; an unknown, malformed or
    other institution's id (and an export id not in that institution's chain) is 404. The internal routes answer 404 the same way.

Not done here (by design): the web page and `/developers` text (T-124), a streaming ZIP writer, a bucket lifecycle rule (ops), the
`docs/dpia.md` entry that is a go-live gate for the export (ADR 0075).
