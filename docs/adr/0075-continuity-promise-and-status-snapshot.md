# ADR 0075: Continuity promise, institution export and final status snapshot

Status: accepted (recommended option taken under the owner's standing permission; the owner can overrule any item).
Revised after security review (H1 key destruction D12; M1 drill lists and one final snapshot D2/D8/D10; M2 key status D10;
M3 least-privilege wording D8/D9; L1 `--expect-sha256`; L2 DPIA go-live requirement).
Docs only: nothing here is built yet. The build tasks are listed at the end and are for the owner to add to `docs/plan.md`.

Task: T-118. Builds on ADR 0001 (signing, no chain), ADR 0019 (platform audit-head key, OpenTimestamps), ADR 0023 (keys.json),
ADR 0069 (holder erasure, tombstones, verify-cli `ERASED`), ADR 0073 (public institution page). Public explanation:
`docs/continuity.md`. Runbook: `docs/deploy/incident-response.md` section 5.

## Context
An outside review asked what happens to credential status if iGARO stops operating. Today authenticity can already be checked
without iGARO: the open-source verify CLI checks a `credential.json` against the institution's published keys. Status
(revoked, suspended, superseded) cannot: it lives only in the iGARO database (ADR 0001, Consequences). If iGARO disappears,
a verifier holding a genuine but revoked credential would see VALID. Institutions also need their own data back if they leave.

We want a promise that is small enough to keep in the MVP: no chain, no new signed credential data, no new role, no holder
accounts. Phase 1 anchoring will make status checkable continuously; this ADR covers the end-of-life case only.

## Decisions

D1. **Three promises.** If iGARO stops operating, or one institution leaves, iGARO (operated by INNOSOM) will:
1. give the institution a **full export** of its data (D2), on request at any time and automatically at shutdown;
2. keep its **public keys** published at the stable address `/i/:slug/keys.json` for at least `N` years (D3), with static copies
   that do not depend on iGARO;
3. produce a **final status snapshot** (D4 to D8): one file listing every credential number with its final status, expiry and
   `dataHash`, signed with the platform audit-head key and timestamped with OpenTimestamps, so anyone can still check a
   credential honestly with the open-source verify CLI after iGARO is gone.

D2. **Full export (institution only, contains personal data, never public).** One ZIP per institution,
`igaro-export-<slug>-<YYYYMMDDTHHMMSSZ>.zip`, containing:
- `manifest.json`: `{"schemaVersion":"igaro.institution-export.v1", institution{id,slug,name}, generatedAt, files:[{path, sha256, bytes}], counts}`;
- `holders.jsonl`: one holder per line (id, fullName, externalId, email, group, photo file name, archivedAt, erasedAt);
  erased holders appear with every personal field `null` (ADR 0069);
- `photos/<holderId>.<ext>`: current holder photos;
- `credentials.jsonl`: one credential per line with id, credentialNumber, type code, stored status, statusSince, issuedAt,
  expiresAt, supersededBy (credential number), and `credentialJson` in exactly the public `credential.json` shape (payload or
  tombstone, dataHash, signature, kid, publicKeysUrl, erased), so each line can be fed to the verify CLI;
- `credential-events.jsonl` and `audit-log.jsonl` (the full hash chain with `prevHash`/`entryHash`; hashed IPs left out);
- `audit-heads.jsonl` (signed daily heads with their `.ots` proofs, base64);
- `credential-types.json`, `keys.json` (public keys only) and, if one exists, the institution's **final** status snapshot
  files (D4). DRILL snapshots are never put in an export (security review M1): a holder or verifier could otherwise be handed a
  non-final list and mistake it for the final one.

Never in the export: private keys or key envelopes, the master key, verification tokens, holder tokens or their hashes,
session/invite/reset tokens, admin password hashes, verification logs and IP hashes. Private keys are not handed over: the
institution's keys are RETIRED when it leaves and it gets new keys from whatever system it moves to (open question Q2).
The export is not signed as a whole and is not a frozen format: its integrity comes from the per-file SHA-256 in the
manifest, the signatures inside each `credentialJson`, and the audit chain. Delivery: a platform admin downloads it through a
short-lived signed URL and passes it to the institution's contact as the Data Processing Agreement says.

D3. **Key publication for `N` years.** `N` is a configured value, `CONTINUITY_KEY_YEARS`, **default 10, minimum 5** (config
refuses less). It is counted from the day iGARO stops operating, or from the day the institution leaves. Where it is stated
(the public `/continuity` text, the Terms, the Pilot Agreement) the same value is used; changing it shortens no promise already
made. During those years `/i/:slug/keys.json` keeps answering with the same body shape (ADR 0023), all keys RETIRED or
COMPROMISED. Fallback copies, made at exit or shutdown and needing nothing from iGARO:
- the public source repository (the one that hosts `tools/verify-cli`), folder `continuity/<slug>/`: `keys.json`, the final
  snapshot's three files (D7), and a README with the snapshot SHA-256;
- the Software Heritage archive of that repository and an Internet Archive (Wayback Machine) capture of `/i/:slug/keys.json`;
- `continuity/platform-keys.json` in the same repository: the platform audit-head public keys (D6).
The static copies have no end date. The snapshot is the trust anchor; the copies are convenience. The README in
`continuity/<slug>/` records the final snapshot's SHA-256, and verifiers are told to use only the list whose SHA-256 matches
that README (and the value the institution received in its export manifest); the CLI can enforce it with `--expect-sha256`
(D10).

D4. **Snapshot schema `igaro.status-snapshot.v1`, one snapshot per institution.** The snapshot file is the UTF-8 bytes of
`JCS(body)` (RFC 8785, the existing `canonicalize` in `packages/core`), with no BOM and no trailing newline. Body members,
all required, no others (an allow-list, unknown members are an error):

| Member | Type and exact format |
|---|---|
| `schemaVersion` | the string `"igaro.status-snapshot.v1"` |
| `snapshotId` | UUID, lowercase hex with hyphens |
| `reason` | `"INSTITUTION_EXIT"`, `"PLATFORM_SHUTDOWN"` or `"DRILL"` |
| `final` | boolean: `true` for INSTITUTION_EXIT and PLATFORM_SHUTDOWN, `false` for DRILL |
| `asOf` | ISO-8601 UTC, whole seconds, `YYYY-MM-DDTHH:MM:SSZ`: the consistent read point (D8), truncated |
| `institution` | object `{id: UUID, slug: string, name: string, status: "ACTIVE" or "SUSPENDED"}` as at `asOf` |
| `auditChainHead` | object `{seq: integer, entryHash: 64 lowercase hex}` of the institution's last audit entry at `asOf`, or `null` if the chain is empty |
| `keys` | array of `{kid, alg: "Ed25519", publicKey: base64url without padding (43 chars, raw 32 bytes), status: "ACTIVE" or "RETIRED" or "COMPROMISED", createdAt: ISO seconds, retiredAt: ISO seconds or null}`; every key of the institution, sorted by `createdAt` then `kid` |
| `credentialCount` | integer, equal to the length of `credentials` |
| `credentials` | array of entries (below), sorted by `credentialNumber` in UTF-16 code-unit order (the order JCS uses for member names); `credentialNumber` is unique within the snapshot |

Credential entry, all members required, no others:

| Member | Type and exact format |
|---|---|
| `credentialNumber` | string, as in the signed payload |
| `dataHash` | 64 lowercase hex, the stored `data_hash` (equal to `SHA-256(JCS(payload))` of the signed payload) |
| `issuerKeyId` | string, the `kid` that signed it |
| `status` | stored status at `asOf`: `"ACTIVE"`, `"SUSPENDED"`, `"REVOKED"` or `"SUPERSEDED"` (DRAFT credentials are left out; EXPIRED is never stored, the verifier computes it from `expiresAt`) |
| `statusSince` | ISO seconds: time of the event that set the current status, or `issuedAt` if it never changed |
| `expiresAt` | ISO seconds or `null`, equal to the signed payload's `expiresAt` |
| `supersededBy` | credential number of the replacement when `status` is SUPERSEDED, otherwise `null` |
| `erased` | boolean: `true` when the holder was erased (ADR 0069; such entries are always REVOKED or SUPERSEDED) |

All timestamps in the snapshot are whole-second UTC with `Z` (keys.json uses milliseconds; the snapshot truncates them).
Integers are JSON integers within 2^53-1. Strings are NFC as stored; the snapshot never normalises them, so the bytes match
the database. Any change to members, formats, ordering or canonical bytes requires `igaro.status-snapshot.v2` and a new
golden set; v1 output must stay byte-identical forever (golden tests in `packages/core`).

D5. **Forbidden content (personal data minimisation).** The snapshot is a public document. It must not contain: holder names,
external ids, emails, attributes, photos or `photoSha256` (a photo hash can be matched to a known photo), salts, signed
payloads or tombstones, verification tokens, holder tokens or any hash of a token, credential UUIDs, revoke/suspend/reissue
reasons (free text that may contain personal data), admin names or emails, IPs or IP hashes, verification-log data, type
attributes or branding. `dataHash` is allowed: it is the salted hash and cannot be linked to a person without the salt, which
only the credential file holds. Credential numbers are allowed: they are system-generated (`YYYY-NNNNNN` per institution) and
carry no personal data. Enforcement is in three places: the database view the worker reads exposes only the allowed columns
(D9), the core builder/validator is an allow-list, and a QA test scans a produced snapshot for sentinel names, emails,
external ids, salts and tokens.

D6. **Signature: the platform audit-head key, domain separated.** `snapshotSha256 = SHA-256(snapshot file bytes)`, lowercase hex.
The signed message is the UTF-8 bytes of `"igaro.status-snapshot.sig.v1:" + snapshotSha256`. It is signed with the platform
audit-head Ed25519 key (ADR 0019, `AUDIT_HEAD_SIGNING_KEY` under `AUDIT_HEAD_WRAP_KEY`), so the worker that already holds that
key signs it and the worker still never touches institution keys. The prefix differs from `igaro.credential.sig.v1:` and
`igaro.audit.head.sig.v1:`, and none of the three is a prefix of another, so no signature can be replayed across them. An
institution admin, or a compromised institution key, cannot produce a snapshot. Signature file (also JCS bytes, no newline):

```
{"alg":"Ed25519","schemaVersion":"igaro.status-snapshot.sig.v1","signature":"<base64url, 86 chars>","signerKid":"<kid>","snapshotSha256":"<64 hex>"}
```

The platform public keys are published as `continuity/platform-keys.json` (D3) and, while iGARO runs, at
`/.well-known/igaro-platform-keys.json`, both in the keys.json shape `{keys:[{kid, alg, publicKey, status, createdAt, retiredAt}]}`.
This is the first public endpoint for the head key; it publishes nothing secret.

D7. **OpenTimestamps and file set.** The digest stamped is `snapshotSha256` itself (the SHA-256 of the file bytes), so the
standard client works on the file: `ots verify <snapshot>.json.ots` with the file beside it. The worker reuses `CalendarTimestamper`
(ADR 0019: submit, keep the pending receipt, upgrade to a Bitcoin attestation on later runs). One snapshot is three files:
- `igaro-status-<slug>-<asOf as YYYYMMDDTHHMMSSZ>.json` (the body, D4),
- the same name with `.sig.json` instead of `.json` (D6),
- the same name with `.json.ots` (pending first, replaced by the complete proof once Bitcoin has confirmed it).
A final snapshot is published (D3) only after its proof is complete, which takes hours, not days.

D8. **Production: a worker job, started by an ops command. No new HTTP endpoint for producing it.**
- Job `continuity.snapshot` in `apps/worker`, payload ids only `{institutionId, reason, snapshotId}`. Ops command
  `pnpm --filter @igaro/worker continuity-snapshot --institution <slug> | --all --reason <REASON>` enqueues one job per
  institution; `deploy/continuity-snapshot.sh` wraps it for production. `--all` is for shutdown and runs while the stack is
  still up.
- The job reads, in one `REPEATABLE READ, READ ONLY` transaction with `app.institution_id` set, exactly these and nothing else:
  from `institutions` the columns `id, slug, name, status`; from `continuity_public_keys` (D9) every row; from
  `continuity_credential_rows` (D9) every row; from `audit_logs` only `seq, entry_hash` of the row with the highest `seq`
  (never `metadata`, which can hold reasons). Each query names its columns; `SELECT *` is forbidden in this job. `asOf` is the transaction start time truncated to the second. This
  gives one consistent point in time without stopping the service.
- Then: build the body with the core builder (which validates and sorts), canonicalize, hash, sign, submit the digest to the
  calendars, write the three files to object storage under `continuity/<institutionId>/<snapshotId>/`, and insert a row into a
  new append-only table `continuity_snapshots (id, institution_id, reason, final, as_of, snapshot_sha256, signer_kid,
  credential_count, storage_prefix, created_at)` (no UPDATE/DELETE, RLS like the head tables) with a partial unique index
  `UNIQUE (institution_id) WHERE final` (security review M1): there is at most one final snapshot per institution, ever, so
  two different "final" lists for the same institution cannot both come from iGARO. A second final run fails; DRILL runs are
  unlimited. A shutdown after an institution has already left does not take a second final snapshot for it. The daily head job upgrades
  pending snapshot proofs as it does for heads.
- Logging: ids, counts and `snapshotSha256` only. Never the key, the envelope, the signature or file contents.
- Drill: `--reason DRILL` once a year (and before go-live) on one institution, run through the CLI check of D10; drill
  snapshots are not published.
- For INSTITUTION_EXIT the order is: the institution confirms in writing and agrees an exit date; until then it keeps
  managing statuses itself and stops issuing by agreement (institution suspension is not used for this, because it would put a
  warning on every verification); on the exit date take the snapshot, retire the keys, produce the export, publish the static
  copies (D3). Whether live `/v/:token` keeps answering after
  exit is open question Q1.
- Considered and rejected for now: a Platform Admin endpoint that also writes a `continuity.snapshot_requested` audit entry.
  It needs new API routes and the worker would need audit write rights; the snapshot already binds the chain through
  `auditChainHead` and the row in `continuity_snapshots` is append-only. It can be added later without changing the format.

D9. **Database access and the real guards (reworded after security review M3).** The worker is not a narrow role today:
`igaro_worker` already has SELECT on all of `institutions` and `audit_logs` (ADR 0019; audit `metadata` can hold free-text
reasons), column SELECT on `credentials.erased_at`, `credential_holders.erased_at`, `credential_types.attribute_schema` and
import tables, plus the job queue. Adding views does not make the worker unable to see personal data, and this ADR does not
claim it. What is added: two views, `security_invoker` and filtered by RLS on `app.institution_id`,
`continuity_credential_rows` (credential_number, data_hash, issuer_key_id, status, status_since, expires_at,
superseded_by_number, erased; non-DRAFT only) and `continuity_public_keys` (kid, public key, status, created_at, retired_at),
so the job never needs a grant on the `credentials`, `credential_holders` or `institution_keys` tables; plus SELECT+INSERT on
`continuity_snapshots`. The guards that actually keep personal data out of the snapshot are: (1) the allow-list builder and
validator in `packages/core` (unknown members refused, every value format-checked), (2) the fixed column lists of D8, and
(3) the QA scan of a produced snapshot for sentinel names, emails, external ids, salts and tokens. Optional hardening, recommended
before the first final snapshot: run the job under a separate login `igaro_continuity` that has only the D8 column grants and
the two views (no `audit_logs.metadata`, no queue tables beyond its own job), instead of `igaro_worker`.

D10. **How the verify CLI reads it (additive; existing options and exit codes 0 to 5 unchanged).** New options:
`--status-snapshot <file.json>` (local file only, up to 512 MiB; the signature file is found by name beside it, or given with
`--snapshot-sig <file>`), `--platform-keys <file>` (required with `--status-snapshot`), `--expect-sha256 <hex>` (optional:
the snapshot's SHA-256 must equal this value, taken from the `continuity/<slug>/` README or the export manifest; mismatch is
exit 1) and `--allow-non-final` (optional, see step 1). With a snapshot, keys come from the snapshot; `--keys` / `--keys-url`
are optional and, if given, are compared with the snapshot (step 3). Order:
1. Snapshot trust: signature file schema, snapshot bytes are exactly their own JCS form, SHA-256 matches (and equals
   `--expect-sha256` if given), Ed25519 signature verifies under `signerKid` from the platform keys, and that key is not
   COMPROMISED. Any failure: exit 1, reason `SNAPSHOT_INVALID`, and the credential is not judged. A snapshot with
   `final: false` (DRILL) is refused with exit 1, reason `SNAPSHOT_NOT_FINAL`, unless `--allow-non-final` is passed; with the
   flag the result is computed but labelled "practice list, not final" (security review M1).
2. The credential's `institutionId` must equal `snapshot.institution.id`; otherwise exit 3 (wrong snapshot file).
3. Key consistency (security review M2). If a current keys document is also supplied (`--keys` or `--keys-url`), for the
   credential's `kid`: different public key bytes in the two documents, or a kid present in one and missing in the other, is
   exit 1 (`KEY_MISMATCH`). A status of COMPROMISED in the keys document wins over ACTIVE or RETIRED in the snapshot, because a
   compromise found after the snapshot is newer information: exit 1 (`KEY_COMPROMISED`). The snapshot can never make a key look
   better than the published keys document. The same applies to `platform-keys.json` for the signer key, which is always the
   current published copy.
4. Integrity and signature of the credential file against the snapshot keys, exactly as today (COMPROMISED key, tampering,
   unknown key: exit 1). Integrity is always checked before status (invariant 7).
5. Find the entry by `dataHash` (never by credential number alone). None: exit 4 NOT FOUND, reason `NOT_IN_SNAPSHOT`.
   `credentialNumber`, `issuerKeyId` or `expiresAt` differing from the signed file: exit 1.
6. Status: REVOKED exit 6, SUSPENDED exit 7, SUPERSEDED exit 8 (shows the replacement's number). These new codes are stable.
7. EXPIRED (signed `expiresAt` before `--now`): exit 2.
8. Tombstone (erased) file whose entry is not REVOKED or SUPERSEDED: exit 1 (inconsistent). Erased files otherwise report the
   status code of step 6.
9. `institution.status` SUSPENDED: exit 0 with result `VALID_WITH_WARNING`.
10. Otherwise exit 0 VALID. Output always prints `asOf`, `final`, `reason` and the snapshot SHA-256 (to compare with the
   README), and with `--allow-non-final` says "practice list, not final: status as of <asOf> only". The CLI checks that the `.ots` file, if present, commits to `snapshotSha256` and tells
   the user to run `ots verify` for the Bitcoin check; it does not verify Bitcoin itself.
Output never contains the salt, the signature, tokens or holder data from the snapshot (it has none) beyond what the CLI already
prints from the credential file. The `/developers` page and its drift test gain the new options and codes when this is built.

D11. **Relation to ADR 0001.** This amends, and does not supersede, ADR 0001's consequence "revocation status still relies on
iGARO servers": after a snapshot exists, final status is checkable without iGARO. Live status between snapshots still relies on
iGARO until Phase 1 anchoring. No signed credential data changes; `igaro.credential.v1` is untouched; no chain is used.

D12. **Key destruction, with a record (security review H1).** Keys that can sign must not outlive their purpose.
- **Institution exit.** Once that institution's final snapshot is signed, its `.ots` proof is complete and its keys are RETIRED,
  destroy every private-key envelope of that institution: the encrypted private key column is set to NULL by a dedicated
  procedure (built by igaro-platform, run by the operator, refused unless the final snapshot row exists). The public key, kid,
  status and dates stay, because keys.json keeps publishing them. Envelopes in older database backups go when backup retention
  prunes them (14 daily + 8 weekly, about 8 weeks); the record states that prune date. Those envelopes are useless without
  `MASTER_KEY`, which is never in a backup.
- **Platform shutdown.** Once the last final snapshot of every institution is signed, every `.ots` proof is complete and the
  exports are delivered: destroy every institution key envelope (as above), then `MASTER_KEY`, `AUDIT_HEAD_SIGNING_KEY`,
  `AUDIT_HEAD_WRAP_KEY`, `IP_HASH_KEY` and `DELIVERY_PAYLOAD_KEY` everywhere they are kept: `deploy/.env.production`, the
  password-manager copy, any KMS, and every database backup and off-server backup copy (destroyed, not left to expire). The
  platform head public keys stay published as RETIRED with `retiredAt` set, so existing snapshots still verify and no new one
  can ever be signed.
- **Record.** Each destruction gets a key-destruction record: date and time (UTC), which kids or secrets, every place a copy
  was, how each was destroyed, who did it and who witnessed it (roles are enough), which backups were covered and the prune date
  for the rest. Never any key material, private-key fingerprint or token. For an exit, the API also writes the audit entry
  `institution.keys_destroyed {kids}` in that institution's chain; for shutdown the record is published in the public repository
  next to `platform-keys.json`.
- A platform key found COMPROMISED before shutdown: mark it COMPROMISED in `platform-keys.json` and re-sign the existing final
  snapshot files with a new platform key. Only the `.sig.json` is replaced; the snapshot bytes, their SHA-256, the README value
  and the `continuity_snapshots` row stay the same, so the one-final rule holds.
- A platform key found COMPROMISED after shutdown cannot be fixed by re-signing (key and data are gone); the OpenTimestamps
  proofs and README SHA-256 values then identify the genuine snapshots (threat model row 28).

## Consequences
- A verifier after shutdown needs three things: the holder's `credential.json`, the institution's snapshot, and
  `platform-keys.json`. All are files; none needs iGARO.
- The snapshot publishes an institution's credential count and the status of each credential number. That is the purpose,
  but it is new processing of pseudonymous data. **A `docs/dpia.md` entry for the published snapshot and for the export is a
  go-live requirement for this feature (security review L2):** no final snapshot is published, and no export delivered, before
  that entry is written and the legal basis is confirmed.
- A compromised platform head key could sign a false snapshot. Mitigations: the OpenTimestamps proof dates the genuine one,
  its SHA-256 is published in the repository README and given to the institution, and the key can be marked COMPROMISED in
  `platform-keys.json` (a later COMPROMISED wins in the CLI, D10 step 3); there is at most one final snapshot per institution
  (D8); keys are destroyed after use (D12). See `docs/threat-model.md` row 28.
- An institution that asks for erasure of all holders at exit turns every ACTIVE credential into REVOKED (ADR 0069), so its
  credentials stop verifying as valid. The exit conversation must make that choice explicit.

## Open questions (owner)
- Q1. After an institution leaves, should `/v/:token` keep answering live (frozen status, institution shown as no longer on
  iGARO) for `N` years, or return a fixed page pointing to the snapshot? Recommended: keep answering with frozen status; needs
  a small API/web task and a DPA check.
- Q2. Should a leaving institution receive its private signing key? Recommended: no (keys are retired; key custody stays simple).
- Q3. `N` = 10 years default: confirm, and confirm INNOSOM can fund hosting `keys.json` for that long (static copies cover the rest).
- Q4. Lawyer review of the Terms and Pilot Agreement wording in `docs/continuity.md`.

## Build tasks (proposed, for `docs/plan.md`; dependency order)
1. igaro-crypto-core: `packages/core/src/status-snapshot.ts` (types, allow-list validator, sorted builder, canonical bytes,
   `snapshotSignatureMessage`, sign/verify) with golden vectors; verify-cli options (`--status-snapshot`, `--snapshot-sig`,
   `--platform-keys`, `--expect-sha256`, `--allow-non-final`) and exit codes 6 to 8 (D10) with tests.
2. igaro-platform: views `continuity_credential_rows` and `continuity_public_keys`, table `continuity_snapshots` with the
   one-final-per-institution unique index (D8), grants (D9; optional `igaro_continuity` login), `CONTINUITY_KEY_YEARS` config,
   `deploy/continuity-snapshot.sh`, the key-envelope destruction procedure and the key-destruction record template (D12).
3. igaro-worker: job `continuity.snapshot` and the ops command (D8), proof upgrade in the daily head run.
4. igaro-api: `/.well-known/igaro-platform-keys.json` (D6) and the institution export (D2; PA-only endpoint enqueuing a worker
   job, with igaro-worker building the ZIP).
5. igaro-web: public `/continuity` page rendering the plain-English text and the configured `N`; footer link on public pages;
   `/developers` updates; 375 px test.
6. igaro-qa: end to end: issue, revoke, suspend, reissue, erase; take a snapshot; stop the whole stack; CLI gives 0/2/4/6/7/8 and
   VALID_WITH_WARNING as expected; a tampered snapshot, an `--expect-sha256` mismatch, a DRILL list without
   `--allow-non-final`, a key mismatch and a later COMPROMISED key all give 1; a second final snapshot is refused; a DRILL list
   never appears in an export; sentinel scan of the snapshot finds no personal data or token.
7. igaro-security-reviewer gates each of the above.
