# Incident response (pilot)

Plain-English runbook for the four incidents most likely in the pilot, the planned exit and shutdown procedure
(section 5, `docs/continuity.md`), and a signing key that leaks after an institution has left or after iGARO has shut down
(section 6). Companion to `docs/deploy/production.md`
(backups, restore, ops alerts) and `docs/threat-model.md`. Times are targets for the pilot, not a service-level promise.
Fill in the contact details before go-live; an empty row is an open item for the owner.

## Roles

| Role | Who | Does |
|---|---|---|
| INNOSOM on-call | [name, phone, email: to fill in] | First responder. Receives `OPS_ALERT_EMAIL` and uptime-monitor alerts. Runs the server, backups and restores. Leads the incident and keeps the log. |
| Platform admin | [name: to fill in] | Works in the dashboard: suspends an institution if needed, reads `/platform/alerts`, helps institutions, writes to them. |
| Institution admin | One or more per institution | Marks their own keys COMPROMISED, reissues or revokes their credentials, tells their holders. |

Keep one incident log (time, who, what was seen, what was done). Never paste a private key, salt, token, password or raw IP
into it, a ticket or an email (CLAUDE.md invariant 9).

## Quick triage (first 15 minutes, any incident)

1. Write down the time and what raised the alarm (ops alert email, uptime monitor, an institution, a verifier).
2. Check `https://DOMAIN/api/v1/ready` and `docker compose ... ps`; read `logs api worker` for `alert: "ops"` lines.
3. Pick the section below. If unsure, treat it as the more serious one.
4. Tell the platform admin. Save the logs (`logs api worker > file`) before restarting anything; delete nothing.

## 1. Suspected signing-key compromise

Signs: a private key or the `MASTER_KEY` may have leaked (lost laptop, leaked backup together with the master key, insider);
credentials appear that the institution did not issue; `KEY_COMPROMISED` or `VERIFICATION_FAILED` rows in `/platform/alerts`.

| When | Who | Action |
|---|---|---|
| Within 1 hour of suspicion | INNOSOM on-call | Work out the scope: one institution's key, or the `MASTER_KEY` (all institutions). Read the institution's audit log (`GET /audit-logs`) for issuance or edits it does not recognise, and compare the chain with the signed daily head hashes. |
| Within 2 hours | Institution admin (platform admin helps by phone) | In the dashboard, Keys: **mark the key compromised** (`POST /institution/keys/:kid/compromise`; a reason and password re-entry are required). From then on every credential signed with that key shows VERIFICATION FAILED on `/v/:token`, and `/i/:slug` shows the key as COMPROMISED. |
| Same time | Institution admin | Rotate to a new ACTIVE key so issuing can continue. |
| Within 1 working day | Institution admin | **Reissue plan:** list the credentials signed with the old key, ACTIVE ones first. Reissue each genuine one (a new credential under the new key; the old one becomes SUPERSEDED). Revoke any credential the institution did not issue, with a reason. |
| Within 1 working day | Platform admin | Tell the institution in writing (template below). If the `MASTER_KEY` was exposed this applies to every institution: replace the master key as described in `production.md` ("Secrets"), then run this table for each institution, starting with the ones that issued most. |
| Ongoing | INNOSOM on-call | Watch `/platform/alerts` and the verification logs for the old `kid`. |

A COMPROMISED key cannot become trusted again. Forged credentials under it fail verification, which is the intended result,
but genuine old credentials fail too until they are reissued, so tell holders before verifiers start phoning them.

This section is for institutions still on iGARO. If the institution has already left (it has its final status list; the
dashboard and `POST /institution/keys/:kid/compromise` then answer 409 `INSTITUTION_LEFT`), or the leaked key is the platform
key that signs status lists and daily heads, use **section 6**.

## 2. Personal-data breach

Signs: someone who should not have access reached the database, a backup, object storage or an admin account; a backup or
export went to the wrong person; the hosting provider reports an incident.

| When | Who | Action |
|---|---|---|
| Immediately | INNOSOM on-call | **Contain:** disable or reset the affected admin account, rotate secrets and access keys that may have leaked, close the exposed port or bucket. Save logs first. |
| Within 24 hours | INNOSOM on-call and platform admin | **Assess:** which institutions; which data (holder names, photos, external ids, attributes, admin emails; verification logs hold only hashed IPs); how many people; whether the data was readable (personal data in the database is not encrypted field by field; the backups' private keys need the `MASTER_KEY`); for how long; any sign of misuse. |
| **Within 72 hours of becoming aware** | Platform admin | **Notify each affected institution** (the controller) using the template below, as the draft DPA says. The institution decides whether to tell the regulator and the holders; offer help. Do not wait for a complete picture: send what is known and update it. |
| After containment | INNOSOM on-call | If signing keys may be exposed, also run section 1. Erasure (ADR 0069) happens only when an institution asks; erased data can stay in backups for about 8 weeks. |

## 3. Credential forgery wave

Signs: several VERIFICATION FAILED or NOT FOUND results, a burst of ops alert emails, a scan spike on one token, or a verifier
reporting a card that does not check out.

1. Platform admin: read `/platform/alerts` and the institution's scan counts; identify the institution and credential numbers.
2. On-call: look at `verification_logs` for the pattern (hashed IPs only). Tokens are 128-bit, so guessing is not practical;
   look for stolen or edited cards instead. Check the rate-limit counters.
3. A FAILED result for a real credential means its stored row no longer matches its signature. Treat it as an integrity
   incident: compare with the latest backup, check the audit chain against the signed heads, and go to section 1 or 2 if
   it points to tampering or access.
4. Forged paper or images that never verify need no system change. Tell the institution and the verifier that the
   `/v/:token` result is the truth. If a genuine credential is being misused, the institution suspends or revokes it with a reason.
5. If an institution account is the source, the platform admin suspends the institution (verification then shows a warning) and resets access.

## 4. Outage

| When | Who | Action |
|---|---|---|
| Within 15 minutes of the alert | INNOSOM on-call | Check `/ready` (database and queue), `docker compose ... ps`, disk space and the certificate. Restart the failed service. Send institutions a short status note if the outage will pass 1 hour. |
| Within 4 hours | INNOSOM on-call | If the database is lost or damaged, **restore from backup** with `deploy/restore.sh` as in `production.md` ("Backups and restore"). If time allows, do the scratch-database drill first. |
| After a restore | INNOSOM on-call | **Re-apply holder erasures** newer than the backup before the services start (`production.md`, "Holder erasures and restores"). Tell institutions what was issued, revoked or suspended after the backup time: it is gone and must be redone. Check the audit chain against the signed heads. |
| After recovery | Platform admin | Confirm with each institution that it can sign in and that a sample credential verifies. |

While the API is down, public verification is down. A holder can still check an original `credential.json` with the
open-source verify CLI, which makes no calls to iGARO.

## 5. iGARO stops operating, or an institution leaves

Not an emergency, but a planned procedure with promises attached. The promise, the snapshot format and the contract wording
are in **`docs/continuity.md`** (public) and ADR 0075. Everything below is built (T-120 to T-127; ADRs 0077 to 0082) and runnable.
Commands are run on the server from the repository root; `DC` is short for
`docker compose -f deploy/compose.prod.yml --env-file deploy/.env.production`. Add `--dry-run` to any
`deploy/continuity-snapshot.sh` command first to see what it will do.

| When | Who | Action |
|---|---|---|
| On the written request (exit) or the shutdown decision | Platform admin | Agree the exit date with the institution (or send the shutdown notice to every institution). Until that date the institution keeps managing statuses itself and stops issuing by agreement (do not suspend it: that puts a warning on every check). Explain that erasing all holders at exit revokes their active credentials. Ask the institution's named contact for every pending holder erasure request and have the institution admin run them **before** the final snapshot, so the list shows them as erased and REVOKED; an erasure after the snapshot still works but the frozen list keeps the earlier status (ADR 0089). |
| Before the exit date | INNOSOM on-call | Check that `https://DOMAIN/i/<slug>/keys.json` and `https://DOMAIN/.well-known/igaro-platform-keys.json` answer, and that `continuity/platform-keys.json` in the public repository lists the same keys and statuses. Check that `CONTINUITY_DATABASE_URL` (the `igaro_continuity` login, ADR 0078 M1, ADR 0079) is set for the worker (production: `CONTINUITY_DB_PASSWORD` in the env file, T-135, `docs/deploy/production.md`): without it only DRILL snapshots work, and the snapshot command now says so at once and queues nothing. Run a drill: `deploy/continuity-snapshot.sh snapshot --institution <slug> --reason DRILL`, then check one credential against it with `igaro-verify credential.json --status-snapshot <drill file>.json --platform-keys platform-keys.json --allow-non-final --expect-sha256 $(sha256sum <drill file>.json | cut -d' ' -f1)` (a drill has no README value, so hash it locally; exit 0, labelled "practice list, not final"). Never publish or export the drill. |
| On the exit date (or for every institution, while the stack still runs, at shutdown) | INNOSOM on-call | Take the final snapshot: exit `deploy/continuity-snapshot.sh snapshot --institution <slug> --reason INSTITUTION_EXIT`; shutdown `deploy/continuity-snapshot.sh snapshot --all --reason PLATFORM_SHUTDOWN` (`--all` is for shutdown only; an institution that already left is skipped, the one-final rule refuses a second). The command waits and prints one line per institution (`created sha256=...`, `refused <CODE>`, `failed`, `still running`) and exits non-zero unless every list was created (or skipped because it already had its final list): do not go on to the next step on anything else. The worker writes the three files to the private bucket under `continuity/<institution id>/<snapshot id>/<sha256>/` (the list's SHA-256 is part of the path, ADR 0079 M1; the register row `continuity_snapshots.storage_prefix` names the one that won), not directly under the snapshot id. From now on the institution is frozen: every institution-admin write answers 409 `INSTITUTION_LEFT` and `/v/:token` adds the "no longer on iGARO" notice (ADR 0080 D5, D6). Retire its ACTIVE key: `$DC exec -T api node apps/api/dist/keys-destroyed-cli.js --institution <slug> --retire-active` (audited as `institution.keys_retired_at_exit`, refused without the final snapshot, a repeat writes nothing; ADR 0081 decision 2). Never use "mark compromised" for this. Produce the full export: platform admin, dashboard `/dashboard/platform/institutions/:id`, "Data export" card (ADR 0082), which calls `POST /institutions/:id/export`. |
| Same day | Platform admin | When the export is READY, press "Download" (it calls `POST .../download`, audited as `institution.export_downloaded`; the 5-minute link is never stored or pasted anywhere) and deliver the ZIP to the institution's named contact only (it holds personal data; the API stops serving it after 7 days). Note the snapshot SHA-256 in the incident log and in the message to the institution; the export manifest holds the same value. |
| Before publishing anything | Platform admin | Confirm `docs/dpia.md` has the entry for the published snapshot and the export (go-live requirement, ADR 0075). If not, stop here. |
| When the OpenTimestamps proof is complete (usually within a day; the daily head job upgrades it) | INNOSOM on-call | Copy the snapshot's three files from the bucket prefix above (`continuity/<institution id>/<snapshot id>/<sha256>/`) (the `.json`, `.sig.json` and the completed `.json.ots`; never anything else from the export) and the current `https://DOMAIN/i/<slug>/keys.json` to `continuity/<slug>/` in the public repository, with a README holding the snapshot SHA-256; request a Software Heritage save and a Wayback Machine capture of `/i/<slug>/keys.json`. From the published copies run `igaro-verify credential.json --status-snapshot igaro-status-<slug>-<asOf>.json --platform-keys platform-keys.json --expect-sha256 <README value> --keys keys.json` on one credential (expected: its frozen status, e.g. exit 0 VALID or 6 REVOKED) and `ots verify igaro-status-<slug>-<asOf>.json.ots`. Only one final snapshot per institution exists; if the job refuses a second, do not work around it. |
| Exit: after the snapshot is signed, timestamped and checked | INNOSOM on-call, witnessed by the platform admin | **Destroy the institution's private-key envelopes:** `deploy/continuity-snapshot.sh destroy-keys --institution <slug>` (`--dry-run` first). It retires any ACTIVE key (repeat-safe), sets every envelope to NULL as the database owner (refused without the final snapshot or while a key is ACTIVE), prints the kids, and writes `institution.keys_destroyed {kids}` in the institution's audit chain through `keys-destroyed-cli.js`. If the last step fails, fix the cause and run `destroy-keys` again. Fill in `docs/templates/key-destruction-record.md` (time UTC, kids, where each copy was, how destroyed, who, witness, backups covered and their prune date, about 8 weeks). Send the record to the institution. |
| Shutdown: after the last final snapshot is signed, timestamped and checked, and every export is delivered | INNOSOM on-call, witnessed by the platform admin | **Destroy every institution key envelope, then `MASTER_KEY`, `AUDIT_HEAD_SIGNING_KEY`, `AUDIT_HEAD_WRAP_KEY`, `IP_HASH_KEY` and `DELIVERY_PAYLOAD_KEY`** in every place: the server env file, the password manager, any KMS, every database backup and off-server backup copy. Mark the platform head keys RETIRED in `platform-keys.json`. Publish the key-destruction record next to it. |
| For [N = 10] years | INNOSOM | Keep `/i/:slug/keys.json` answering (all keys RETIRED or COMPROMISED). |

Never publish or export a drill snapshot, never publish an export, and never publish anything with holder names, photos,
emails, external ids, salts or tokens. The key-destruction record never contains key material or tokens. A key (institution
or platform) that leaks after the final snapshot, after key destruction, or after shutdown is handled in **section 6**.

## 6. A signing key leaks after an institution has left, or after iGARO has shut down

Section 1 does not work here. After an institution's final snapshot, `POST /institution/keys/:kid/compromise` answers 409
`INSTITUTION_LEFT` and changes nothing (ADR 0081 decision 1): there is no institution admin left to act, so a leak after exit
is an INNOSOM operator incident. The institution's keys are RETIRED and their private-key envelopes destroyed (ADR 0081
decisions 2 and 3), and checking relies on the published keys, the continuity archive (`continuity/` in the public repository)
and the final status list. Decisions behind this section: **ADR 0085**. `DC` is the compose prefix from section 5.

### 6.1 Cases

| Case | How it could happen | Which key |
|---|---|---|
| **A. Institution key after exit** | An old database backup taken before destruction (envelopes stay in backups until pruned, about 8 weeks) **together with** `MASTER_KEY`, which is never in a backup; or a decrypted copy taken by an insider while the key was live. iGARO never hands private keys to institutions (ADR 0075 D2), so "a copy the institution kept" means that rule was broken somewhere: treat it the same. | One institution's Ed25519 key (`kid` in `/i/<slug>/keys.json`) |
| **B. Platform key, while iGARO still runs** | `AUDIT_HEAD_SIGNING_KEY` with `AUDIT_HEAD_WRAP_KEY` leaked (env file, password manager, off-server copy) after a final list was signed. | The platform audit-head key (`signerKid` in the `.sig.json`; listed in `/.well-known/igaro-platform-keys.json` and `continuity/platform-keys.json`) |
| **C. Platform key, after shutdown** | A copy of the platform secrets survived destruction (a missed backup or vault copy). | Same as B |

If `MASTER_KEY` itself leaked while other institutions are still on iGARO, run section 1 for every live institution as well.

### 6.2 What a forger can and cannot do

Results below are what `tools/verify-cli` actually returns (`cli.ts`, `snapshot-verify.ts`). "List" means the institution's
final status list with its `.sig.json`, checked with `--status-snapshot ... --platform-keys platform-keys.json --expect-sha256
<README value>`. Exit codes: 0 valid, 1 verification failed, 2 expired, 3 input error / wrong list, 4 not found, 5 erased
(only without a list), 6 revoked, 7 suspended, 8 superseded.

Important: with a list, the tool checks the credential against the institution keys **inside the list** and takes every
status from the list. Only `--expect-sha256` (the README fingerprint) ties the **statuses** to the real final list. A genuine
`--keys` file ties only the **keys**: it stops a forged list that names a forger's key, but not a forged list that keeps the
genuine keys and changes a status (for example REVOKED to ACTIVE). Since T-133 the tool refuses a list check without `--expect-sha256` (exit 3), with or without `--keys`, unless
`--trust-platform-key-only` is passed; with that flag every result is labelled "status not tied to the institution"
(`"tiedToInstitution": false` in JSON) and is only as trustworthy as the platform key (see cases B and C). Always pass the fingerprint.

**Case A, institution key leaked, before it is marked COMPROMISED** (RETIRED in `keys.json`; the final list itself holds the
key as it was when the list was taken, normally ACTIVE, because the list is taken before `--retire-active`):

| What the forger makes | Checked how | Result |
|---|---|---|
| A new `credential.json` with a new or altered credential number (or any altered field) signed with the leaked key | Offline, **without** a list: `igaro-verify forged.json --keys keys.json` | **Exit 0 VALID. The forgery passes.** A RETIRED key keeps verifying, and a forger can set any `issuedAt`, so no date check helps. Offline signature-only checks of this institution are no longer safe. |
| Same | **With** the list (with or without `--keys`) | **Exit 4 NOT FOUND** (reason `NOT_IN_SNAPSHOT`): the list is looked up by `dataHash` and the forged data hash is not in it. Reusing a genuine credential number with different data gives the same exit 4. |
| Same | Against the **live** keys: `--keys-url https://DOMAIN/i/<slug>/keys.json`, or a credential URL on DOMAIN with no keys option | **Exit 0 VALID until the key is marked COMPROMISED (6.3)**, because the live document serves the key as RETIRED until then. Until then, tell verifiers to use the static copy `continuity/<slug>/keys.json` (once updated) or the final list, never the live URL. |
| Same, served from the forger's own site | The credential given as a URL **without** `--keys` | **Exit 0 VALID, always, before and after the key is marked COMPROMISED.** With no keys option the tool fetches `keys.json` from the same site that serves the credential (`resolvePublishedKeysUrl` in `sources.ts`), so a forger's site serves its own keys. A credential URL is never trustworthy on its own: always pass `--keys` (or `--keys-url` to DOMAIN or the static copy). |
| A forged erasure record (the leaked key signs any data hash; the "erased" details are unsigned) | Offline, without a list | **Exit 5 ERASED.** |
| Same | With the list | Exit 4 if the data hash is not in the list. If it copies a genuine entry's data hash, number, kid and expiry: exit 6 or 8 for a REVOKED or SUPERSEDED entry (no gain: that is the true status), exit 1 `TOMBSTONE_INCONSISTENT` for an ACTIVE or SUSPENDED entry. |
| Same, while iGARO still hosts the institution | Scan of the card's QR, `/v/:token` | **NOT FOUND**: the forger cannot create a verification token in the database. A QR copied from a genuine card shows the genuine holder's data, not the forger's. |
| Change a genuine credential's status | Any | **Cannot.** Status is not signed by the institution key; the list is signed by the platform key. |

**Case A, after the key is marked COMPROMISED** (6.3, "Mark the key COMPROMISED" and "Static copies"):

| Checked how | Forged credential | Genuine credential |
|---|---|---|
| Offline, without a list, with the updated `keys.json` (static copy, or the live URL after the key is marked COMPROMISED) | Exit 1 (`KEY_COMPROMISED`) | Exit 1 as well |
| With the list and `--expect-sha256`, **without** `--keys` (the list's own copy of the key stays as it was when the list was taken, ACTIVE or RETIRED; it cannot change) | Exit 4 NOT FOUND | Its frozen status: 0, 2, 6, 7 or 8 |
| With the list **and** the updated `--keys keys.json` | Exit 1 (`KEY_COMPROMISED`, the later status wins, ADR 0075 D10 step 3) | Exit 1 as well |
| `/v/:token` while iGARO still hosts | NOT FOUND (no token) | VERIFICATION FAILED, with no details and no "left" notice; logged as `KEY_COMPROMISED`; no ops alert email |

So once marked, genuine credentials of that key only check out with the final list and `--expect-sha256`, without `--keys`. The institution should
reissue them in whatever system it now uses. Say this plainly in every message.

**Cases B and C, platform key leaked:**

| What the forger makes | Checked how | Result |
|---|---|---|
| A forged status list that keeps the institution's genuine keys and changes statuses (e.g. a revoked credential shown ACTIVE, or genuine ones shown REVOKED), signed with the leaked key | With `--expect-sha256 <README value>` | **Exit 1** (`SNAPSHOT_INVALID`, "SHA-256 of the snapshot file does not equal --expect-sha256"). The fingerprint is checked before the signer. |
| Same | **Without** `--expect-sha256`, key not yet COMPROMISED, **with or without** a genuine `--keys` | **Exit 3, refused** (T-133): the tool asks for `--expect-sha256`. With `--trust-platform-key-only` it runs and a revoked credential would show exit 0 VALID, labelled "status not tied to the institution". `--keys` does not help: the keys match, and statuses come only from the list. |
| Same | Key marked COMPROMISED in `platform-keys.json` | **Exit 1** (`SNAPSHOT_INVALID`, "platform key ... is marked COMPROMISED"), and so is **every genuine list** that key signed until it is re-signed (case B only; impossible in case C). |
| A forged list naming **its own institution key** (the forger's public key under the institution's id, any kid) and a forged credential signed with it, listed ACTIVE; no `.ots` file (the tool then says "timestamp not checked" and carries on) | List check with **neither** `--expect-sha256` nor `--keys` | **Exit 3, refused** (T-133). With `--trust-platform-key-only`: **exit 0 VALID, for any institution**, labelled not tied. The platform key alone is enough to forge a credential that passes a list check, because the credential is checked against the keys inside the list. |
| Same | With `--expect-sha256 <README value>` | **Exit 1** (`SNAPSHOT_INVALID`, fingerprint mismatch). |
| Same | With a genuine `--keys keys.json` (static copy or live URL), without `--expect-sha256` | **Exit 3, refused** (`--keys` alone no longer lets a list check run). With `--trust-platform-key-only` as well: **exit 1** (`KEY_MISMATCH`: the kid is missing from the genuine keys file, or its public key bytes differ). This stops only this variant; the status-flip variant above is only labelled not tied. |
| A forged `.ots` proof | `ots verify` | It can only timestamp the forged file's own SHA-256, at a date after the forger got the key (which may be before the genuine list was published, so a date alone does not decide; the README fingerprint does). |
| Forged daily audit heads (case B) | Dashboard "verify chain" | Once the key is marked COMPROMISED, heads it signed show as not valid (`compromisedKeyDays`, ADR 0081 decision 4), forged and genuine alike. |
| A forged credential | Offline, without a list; or `/v/:token` | **Cannot** with the platform key alone (no institution key, no token). In a list check, see the rows above: `--expect-sha256` stops every forged list; a genuine `--keys` stops only a list that names a forger's key. Since T-133 the tool refuses any status result without `--expect-sha256` unless `--trust-platform-key-only` is passed, and then labels it not tied. |

### 6.3 Response

| When | Who | Action |
|---|---|---|
| First 15 minutes | INNOSOM on-call | Quick triage above. Open the incident log. Never copy the leaked key, the backup file or `MASTER_KEY` into the log, a ticket or chat (invariant 9): write down only where it was found and who holds the evidence. |
| Within 2 hours | INNOSOM on-call | **Confirm the leak.** Case A: get one suspect `credential.json` and run (a) `igaro-verify suspect.json --keys continuity/<slug>/keys.json` and (b) `igaro-verify suspect.json --status-snapshot igaro-status-<slug>-<asOf>.json --platform-keys continuity/platform-keys.json --expect-sha256 <README value>`. Exit 0 on (a) and exit 4 on (b) means a valid signature on something iGARO never issued: the key is in someone's hands. Or confirm by evidence: an unencrypted key, or an envelope plus `MASTER_KEY`, found outside iGARO. Case B or C: a `.sig.json` that verifies under the platform `kid` for a file with `"final":true` whose SHA-256 is not in any README (DRILL lists are signed by the same key and are never in a README, so they prove nothing), a daily head not in the database, or the secret found outside iGARO. Not confirmed: keep watching, write down why, and decide again within 1 working day. |
| Within 4 hours of confirming | INNOSOM on-call **and** platform admin (two people) | **Approve the change.** No web session can do it after exit, so the record is the incident log plus a signed git change in the public repository: one person makes a signed commit (`git commit -S`), the second checks it against the incident log and adds a signed tag (`git tag -s continuity-<slug>-compromised-<YYYYMMDD>` or `continuity-platform-compromised-<YYYYMMDD>`). Commit and tag message: kid, "COMPROMISED", date and time UTC, incident reference, a reason without personal data, both approvers' roles. |
| Same time, case A while hosted | INNOSOM on-call | **Mark the key COMPROMISED in the database**, so `/i/<slug>/keys.json` and `/v/:token` change. The command (T-131, ADR 0085 decision 2, built): `$DC exec -T api node apps/api/dist/keys-destroyed-cli.js --institution <slug> --compromised <kid> --reason "<text>" --incident <ref>`. It needs the final snapshot, writes one audit entry `key.compromised_after_exit` (no actor; reason and incident reference inside), creates no replacement key and prints only slug, kid and audit seq. Already COMPROMISED: nothing is written. Do not edit `institution_keys` by hand and do not use "mark compromised" in the dashboard (409 after exit). Until it has run, the live `/i/<slug>/keys.json` still says RETIRED, so `--keys-url` and URL checks pass forgeries (exit 0): tell verifiers to use the final list with `--expect-sha256`. |
| Same time, case A | INNOSOM on-call | **Static copies:** in `continuity/<slug>/keys.json` change only that key's `"status"` to `"COMPROMISED"` (or, once the key is marked COMPROMISED, replace the file with a fresh download of `/i/<slug>/keys.json`); add a dated "Key compromised" paragraph to `continuity/<slug>/README.md`. Never touch the snapshot files or the README fingerprint. Request a new Software Heritage save and Wayback capture. |
| Same time, case B | INNOSOM on-call | Set the key to `"COMPROMISED"` in `AUDIT_HEAD_KEYS_META` (keep `createdAt`, set `retiredAt`), generate a new head key (`$DC run --rm --no-deps tools node deploy/gen-audit-head-key.mjs`; its output is secret), put the new `AUDIT_HEAD_SIGNING_KEY`, `AUDIT_HEAD_WRAP_KEY`, `AUDIT_HEAD_KEY_ID` in the env file and **add** its public key to `AUDIT_HEAD_PUBLIC_KEYS` (keep the old one), then `$DC up -d api worker`. Check `/.well-known/igaro-platform-keys.json` shows the old key COMPROMISED and the new one ACTIVE. Update `continuity/platform-keys.json` to the same list in the same signed commit. Then **re-sign every published final list** under the new key (only the `.sig.json` changes; the snapshot bytes, SHA-256, README value and one-final rule stay). The command (T-132, ADR 0085 decision 3, built): `$DC exec -T worker node apps/worker/dist/continuity-snapshot-cli.js --resign --all --previous-signer <old kid>` (or `--institution <slug>` for one). Run it after `$DC up -d api worker` above, so the worker holds the NEW key. For each institution with a FINAL list it checks first that the stored list still hashes to the register's SHA-256, is exact `igaro.status-snapshot.v1`, and that its `.sig.json` names the old kid; then it keeps the old signature as `<name>.sig.<old kid>.json` next to it (never publish that file) and writes the new `.sig.json`. It writes nothing for an institution it refuses, never touches DRILL lists, the snapshot, the `.ots` or the register row, and prints only slug, outcome, refusal code and snapshot id. It refuses when the current `AUDIT_HEAD_KEY_ID` is the old kid (SAME_KEY); a list already signed with the current key reports `already_resigned` only if the saved `<name>.sig.<old kid>.json` proves it (T-134); otherwise it prints `not_proven` ("no earlier signature by <kid> was found: check --previous-signer and that the worker has the NEW key"), writes nothing and exits 1; it refuses when the worker's `AUDIT_HEAD_KEYS_META` marks the current key COMPROMISED (`SIGNER_COMPROMISED`); a repeat after success writes nothing; institutions without a FINAL list are skipped under `--all`. Exit 1 if any institution was refused or not proven. Then publish each new `.sig.json` (same file name as before) in the same signed commit as `continuity/platform-keys.json`, and check one list with the CLI and its README `--expect-sha256`: exit 0 with the new key, exit 1 with the old signature. Until it has run and been published, every published list fails in the CLI (exit 1): say so in the public notice. |
| Same time, case C | INNOSOM (whoever holds the public repository) | Set the key to `"COMPROMISED"` in `continuity/platform-keys.json` and publish a dated notice next to it. Re-signing is impossible (keys and data are gone): every list it signed now fails in the CLI (exit 1), forged or genuine. The genuine lists are still identified by their README SHA-256, the institution's export manifest, git history and Software Heritage, and their `.ots` dates (ADR 0075 D12). If `/i/<slug>/keys.json` is still served, update it as for case A (how it is served after shutdown is open question Q2 in ADR 0085). |
| While iGARO still hosts (A, B) | INNOSOM on-call | **Check what `/v/:token` shows.** Case A after the key is marked COMPROMISED: every credential of that kid shows VERIFICATION FAILED (no details, no "left" notice); other kids of the institution keep their frozen status with the "no longer on iGARO" notice. Case B: `/v/:token` is unaffected (it never reads status lists or heads). |
| Within 1 working day | Platform admin | **Tell people.** The institution's named contact (from the exit record) with the template below; they decide whether to tell holders, and holders of that kid need a reissue from the institution's new system. The public notice: a dated paragraph in the `continuity/` README (case A in `continuity/<slug>/README.md`, cases B and C in `continuity/README.md`) and on `/continuity` while it is served. |
| Within 5 working days | INNOSOM on-call and platform admin | Post-incident review (checklist below). Also: how the key got out (which backup, which copy), whether backup pruning and key destruction were done as recorded, and whether the key-destruction record must be corrected (add a dated note; never rewrite it). |

Short notice text (adapt; no personal data, no key material):

```
Subject: iGARO continuity notice: signing key [kid] of [institution] marked COMPROMISED, [date UTC]
On [date] we confirmed that the [institution signing key | iGARO platform key] [kid] was exposed after
[institution] left iGARO [or: after iGARO stopped operating]. It is now marked COMPROMISED in
continuity/[slug]/keys.json [continuity/platform-keys.json] (signed commit [hash], tag [name]).
What this means: a credential file checked without the final status list may be forged. Check with the
final status list AND --expect-sha256 [README value]; a credential not in that list is not genuine.
[Case A: Do not check against the live address https://[DOMAIN]/i/[slug]/keys.json or a credential URL
until we confirm it shows COMPROMISED; use continuity/[slug]/keys.json from the public repository.
Genuine credentials signed with [kid] now fail checks that use the current keys file; ask
[institution] for a reissued credential.] [Case B/C: a status list check run with --trust-platform-key-only (no --expect-sha256) can
be fooled, for any institution, into accepting a forged credential or showing a revoked one as valid;
passing --keys does not prevent the second; the tool refuses to run without one of them. Lists signed with [kid] fail until re-signed; the genuine
list is the one whose SHA-256 is [value].]
Never trust a credential given only as a web address: always pass --keys (or --keys-url to the
official address or the continuity copy).
Contact: [INNOSOM contact]
```

## Message template (to an institution)

```
Subject: iGARO incident [short name], [date]
From: [name, role]; INNOSOM on-call contact [phone/email]
What happened (known so far): [one or two plain sentences]
When it started and when we found it: [times, timezone]
What it affects at your institution: [credentials / holders / nothing found so far]
What we have done: [contained, key marked compromised, restored, ...]
What we need you to do: [mark key compromised, reissue, tell holders, reply by ...]
Next update: [time]
```

## Post-incident review checklist (within 5 working days)

- [ ] Timeline complete (first sign, detection, containment, recovery), with who did what.
- [ ] Root cause, and which control failed or worked (audit chain, integrity check, RLS, key custody).
- [ ] Every affected institution informed; notification times checked against the 72-hour target.
- [ ] Data affected listed; no secret or personal data copied into the review itself.
- [ ] Backups, keys and secrets rotated wherever they may have been exposed.
- [ ] Tests or alerts added so it is caught earlier (add a `docs/plan.md` task if code is needed).
- [ ] `docs/threat-model.md` and `docs/dpia.md` updated; this runbook corrected where it was wrong or slow.
- [ ] Review shared with the platform admin and the owner.
