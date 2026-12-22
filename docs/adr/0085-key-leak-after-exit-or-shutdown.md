# ADR 0085: A signing key that leaks after exit or shutdown (T-130)

Status: accepted (recommended option taken under the owner's standing permission; the owner can overrule any item).

Builds on ADR 0075 (continuity, D10 and D12), ADR 0078 (database), ADR 0080 (continuity API, D1 and D6) and ADR 0081 (hardening,
decisions 1 to 4). Amends ADR 0081 decision 1 (adds an operator path); supersedes nothing. Runbook:
`docs/deploy/incident-response.md` section 6.

## Context
T-130 asked for a runbook for an institution key that leaks after the institution has left, and for the platform key (which signs
final status lists and daily heads) leaking after a final list was signed or after shutdown. Checking the code for every step
found what exists and what does not:

- Exists: `keys-destroyed-cli.js --retire-active | --kids | --all-destroyed` (no "compromised" mode); `markCompromised` refuses with
  409 `INSTITUTION_LEFT` after exit, by design; the `igaro_guard_institution_key` trigger allows RETIRED to COMPROMISED and makes
  COMPROMISED final; `AUDIT_HEAD_KEYS_META` (config plus restart) marks a platform key COMPROMISED for
  `/.well-known/igaro-platform-keys.json` and the dashboard chain check; `deploy/gen-audit-head-key.mjs` makes a new head key;
  the verify CLI fails a list whose signer is COMPROMISED and a credential whose key is COMPROMISED in `--keys`.
- Missing: (1) any audited way to mark a RETIRED key COMPROMISED after exit; (2) any way to re-sign an existing final list under
  a new platform key, which ADR 0075 D12 and incident-response section 5 already promised ("only the `.sig.json` changes");
  (3) any CLI guard against a status-list check that nothing ties to the real institution (security review H1, below).

Verified exposure (tools/verify-cli): a credential forged under a leaked institution key is exit 0 offline without a list (a
RETIRED key keeps verifying) and exit 4 `NOT_IN_SNAPSHOT` with the final list (lookup by `dataHash`); `/v/:token` gives NOT FOUND
because no token can be created. Until the key is marked COMPROMISED in the database, `--keys-url` against the live
`/i/:slug/keys.json` and URL credentials (keys from the same server) also give exit 0, because the live document says RETIRED.
A list forged under a leaked platform key fails with `--expect-sha256` (exit 1) and is accepted without it. Worse (security review
H1 on T-130): the CLI checks the credential against the institution keys **inside the list** (`snapshot-verify.ts` step 4), so the
platform key alone is enough to forge a credential: a forged list naming the forger's own public key under the institution's id,
with a forged entry ACTIVE and no `.ots` file, gives exit 0 for any institution when neither `--expect-sha256` nor `--keys` is
passed. `--expect-sha256` gives exit 1 (fingerprint mismatch); a genuine `--keys` gives exit 1 (`KEY_MISMATCH`). But `--keys`
ties only keys, not statuses (security re-review M): statuses always come from the list, so a forged list that keeps the genuine
keys and flips a REVOKED entry to ACTIVE gives exit 0 with `--keys` alone. Only `--expect-sha256` ties statuses to the real list.
Separately, a credential given as a URL without a keys option takes `keys.json` from the same site (`resolvePublishedKeysUrl`),
so a forger's site vouches for itself; such a check is never trustworthy, before or after T-131.

## Decisions

1. **A confirmed leak is always published as COMPROMISED, even after exit (fail closed).** Key status must be truthful, and this is
   what invariants 7 and 8 and ADR 0075 D10 ("a later COMPROMISED wins") already require. Accepted cost: genuine credentials of
   that kid then fail on `/v/:token` and in any CLI check that uses the current keys file; they still check out with the final
   list and `--expect-sha256` without `--keys`, because the list's own key copy is frozen as it was when the list was taken
   (normally ACTIVE: the list is taken before `--retire-active`) and forged ones are not in it. The institution reissues in
   its new system. Alternative considered: leave the key RETIRED and rely on the final list. Not taken: offline signature-only
   checks would keep passing forgeries, and a published RETIRED status would be false.

2. **New operator command for case A (T-131, igaro-api).** A new mode of the existing operator CLI, in the same pattern as
   `--retire-active` (ADR 0081 decision 2) and not an HTTP route:
   `node apps/api/dist/keys-destroyed-cli.js --institution <slug> --compromised <kid> --reason "<text>" --incident <ref>`.
   - Runs as the API's own login (`APP_DATABASE_URL`, `igaro_app`: RLS and append-only audit grants apply). Never loads
     `MASTER_KEY` and never touches key material, so it works whether or not envelopes are destroyed, and after `MASTER_KEY` is gone.
   - Refuses (exit 1, fixed code, nothing written): `INVALID_SLUG`, `INVALID_KIDS` (kid format), `INVALID_REASON` (reason required,
     1 to 500 characters after trimming), `INVALID_INCIDENT` (`^[A-Za-z0-9._-]{1,64}$`), `INSTITUTION_NOT_FOUND`,
     `NO_FINAL_SNAPSHOT` (before exit the institution admin uses `POST /institution/keys/:kid/compromise`), `KEY_NOT_FOUND`,
     `KEY_ACTIVE` (after exit no key should be ACTIVE; run `--retire-active` first so the exit is audited in its normal order).
   - A key already COMPROMISED: nothing written, exit 0 ("already COMPROMISED"). Concurrent calls write one entry.
   - Otherwise, in one transaction under the institution row lock (as `rotate`, `markCompromised`, `retireKeysAtExit`) and the
     per-institution audit lock: set `status = 'COMPROMISED'`, keep `retired_at` as it is (`COALESCE(retired_at, now())`), create
     **no** replacement key, and append ONE entry `key.compromised_after_exit` with `actorId: null`, `targetType: 'institution_key'`,
     `targetId: <kid>`, `metadata: {kid, previousStatus: "RETIRED", reason, incident}`.
   - Prints the slug, kid, outcome and audit seq only; the reason is stored in the audit entry and never printed or logged
     (invariant 9 does not cover reasons, but they may hold personal data).
   - Allowed on a frozen institution for the same reason holder erasure is (ADR 0080 D6): it can only make a result worse.
   `markCompromised` keeps answering 409 after exit (ADR 0081 decision 1 unchanged for web sessions).

3. **Re-sign a final list under a new platform key (T-132, igaro-worker).** Needed for case B; ADR 0075 D12 already assumes it.
   An operator command in the worker, which already holds the head key:
   `node apps/worker/dist/continuity-snapshot-cli.js --resign (--institution <slug> | --all) --previous-signer <kid>`.
   - Reads the institution's FINAL `continuity_snapshots` row and its `.json` file from its `storage_prefix`; refuses unless the
     file's SHA-256 equals the row's `snapshot_sha256`, the bytes are exact `igaro.status-snapshot.v1`, and the existing `.sig.json`
     names `--previous-signer`. Refuses when the current `AUDIT_HEAD_KEY_ID` equals `--previous-signer` (re-signing with the leaked
     key is pointless). DRILL rows are never re-signed.
   - Writes a new `igaro.status-snapshot.sig.v1` file over the same message `"igaro.status-snapshot.sig.v1:" + snapshotSha256`
     with the current key, after copying the old one to `<name>.sig.<previous kid>.json` under the same prefix (kept, never
     published). The snapshot bytes, the `.ots` file, the SHA-256, the row (append-only; its `signer_kid` stays the original signer)
     and the one-final rule are untouched.
   - Logs ids, kids and SHA-256 only; never the key, envelope or signature. The new `.sig.json` is published by the operator in the
     same signed commit as the updated `platform-keys.json`.
   Past daily heads signed by the leaked key are not re-signed: the dashboard keeps showing those days as not valid
   (`compromisedKeyDays`, ADR 0081 decision 4). See Q3.

4. **Case C (platform key after shutdown): mark it COMPROMISED in `continuity/platform-keys.json`, accept that every list it
   signed then fails in the CLI.** Fail closed, consistent with ADR 0075 D10 and D12. Genuine lists stay identifiable by hand
   (README SHA-256, export manifest, git history, Software Heritage, `.ots` date). No code. The CLI relaxation is Q1.

5. **Approval and record without a web session.** Two people (INNOSOM on-call and platform admin): a signed commit in the
   public repository by one and a signed tag by the other, message with kid, status, UTC date, incident reference and a reason
   without personal data; the same incident reference goes into the audit entry of decision 2. Static copies are edited only in
   the `"status"` member of the key (or replaced by a fresh download of the served document); snapshot files and README
   fingerprints are never edited.

6. **No workaround in the meantime.** (Both are now built; this applied until they were merged.) Until T-131 and T-132 are merged, the runbook says to record the gap, update the static
   copies and tell verifiers to use the final list with `--expect-sha256` or the static `continuity/<slug>/keys.json`, never the live
   keys URL. Hand edits of `institution_keys` or reuse of `markCompromised` are not allowed.

7. **The CLI must not give a clean status result from a list whose statuses nothing ties to the real final list (T-133,
   igaro-crypto-core).** Only `--expect-sha256` does that; `--keys`/`--keys-url` ties keys only. A status snapshot check without
   `--expect-sha256` is trusting the platform key alone, which H1 and the re-review show is enough to forge a credential (no
   `--keys`) or to flip a status (with `--keys`). Done in T-133: refuse it with exit 3 (input error: "pass --expect-sha256 from the
   continuity README"), whether or not `--keys` is given, unless the new flag `--trust-platform-key-only` is passed; with that
   flag the check runs as today but every result is labelled "status not tied to the institution: the platform key alone vouches
   for this list" in human output and `"tiedToInstitution": false` in JSON. Exit codes 0 to 8 keep their meanings; this only adds
   a refusal case to exit 3. Alternatives considered: a warning only (not taken: scripts read exit codes, not warnings); accepting
   `--keys` as enough (not taken: it does not tie statuses). `/developers`, `docs/continuity.md` section 4 and `continuity/README.md` already
   show `--expect-sha256` in every example, so documented use is unaffected.

## Open questions for the owner
- **Q1.** After shutdown, should the CLI accept a list whose platform signer is COMPROMISED **only** when `--expect-sha256` matches
  (and the `.ots`, if present, commits), labelled with a warning? It would keep status checking alive after case C. It relaxes a
  security check and changes ADR 0075 D10 step 1, so it needs the owner and igaro-security-reviewer; no task is added until then.
- **Q2.** ADR 0075 D3 promises `/i/:slug/keys.json` for N years after shutdown but does not say how it is served once the stack
  is gone (the API on a retained database, or a static host). With the API, T-131's command works; with a static host, the file
  is replaced. Decide before shutdown.
- **Q3.** Should past daily heads signed by a compromised head key be re-signed (they are already OpenTimestamped), or is the
  "not valid for those days" display acceptable?

## Consequences
- After T-131, a leak after exit is one audited command plus static-copy updates, with no new key and no web route.
- After T-132, a platform key leak before shutdown no longer breaks every published list.
- Genuine credentials under a compromised institution key are only checkable with the final list and `--expect-sha256`
  without `--keys`; the public notice must say so.
- After T-133, a leaked platform key alone can no longer produce a clean exit 0 for a forged credential or a flipped status
  through documented or default CLI use (with or without `--keys`); it still can for a verifier who passes
  `--trust-platform-key-only`, and the output says so.
- A credential URL checked without `--keys` stays untrustworthy by design (keys from the same site); the runbook and notices
  say to always pass `--keys`.
- `docs/threat-model.md` row 28 points to this ADR.

## Implementation note (T-132)
Decision 3 is built as `apps/worker/src/continuity-resign.ts` (library) and `continuity-resign-cli.ts`, reached through the
`--resign` mode of `continuity-snapshot-cli.ts`. It uses `WORKER_DATABASE_URL` (read only), the new head key
(`AUDIT_HEAD_SIGNING_KEY`, `AUDIT_HEAD_KEY_ID`, `AUDIT_HEAD_WRAP_KEY`) and `S3_*`; no pg-boss, no job. Details taken under the owner's
standing permission, where the task text did not settle them:
- Refusal codes (fixed, nothing written, exit 1): `SAME_KEY`, `NOT_FOUND`, `NO_FINAL`, `FILES_MISSING`, `SHA_MISMATCH`,
  `BAD_SNAPSHOT` (not exact v1, not final, id/slug/file name not matching the row), `BAD_SIGNATURE_FILE`,
  `PREVIOUS_SIGNER_MISMATCH`, `BACKUP_CONFLICT`. Usage errors exit 2.
- A list whose `.sig.json` already names the current key reports `already_resigned` (exit 0, nothing written), so a repeat or a
  re-run of `--all` is safe. Under `--all`, institutions with no FINAL row are `skipped_no_final`; with `--institution` the same
  case is `NO_FINAL` (refused). Under `--all` one refusal does not stop the others; the exit code is 1 if any was refused.
- The old signature copy is never overwritten with different bytes (`BACKUP_CONFLICT`); the same bytes from an interrupted run are accepted.
- The new signature is verified against the new public key before anything is written.

## Implementation note (T-131)
Decision 2 is built as `markCompromisedAfterExit` in `apps/api/src/keys-destroyed.ts` and the `--compromised <kid> --reason --incident`
mode of `keys-destroyed-cli.ts`, as specified. Details taken under the owner's standing permission: the institution row lock
already serialises every key change, so concurrent calls write one entry; a repeat with a different reason writes nothing (the
first reason stays the record); the reason is stored trimmed, in the audit entry only.
