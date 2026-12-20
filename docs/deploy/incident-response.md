# Incident response (pilot)

Plain-English runbook for the four incidents most likely in the pilot, plus the planned exit and shutdown procedure
(section 5, `docs/continuity.md`). Companion to `docs/deploy/production.md`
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
are in **`docs/continuity.md`** (public) and ADR 0075. The snapshot tool and the export are not built yet (ADR 0075, "Build
tasks"); until they are, this section is the plan, not a runnable procedure.

| When | Who | Action |
|---|---|---|
| On the written request (exit) or the shutdown decision | Platform admin | Agree the exit date with the institution (or send the shutdown notice to every institution). Explain that erasing all holders at exit revokes their active credentials. |
| Before the exit date | INNOSOM on-call | Check that `/i/:slug/keys.json` and `/.well-known/igaro-platform-keys.json` answer, and that `continuity/platform-keys.json` in the public repository matches. Do a drill snapshot (`--reason DRILL`) and check it with the verify CLI. |
| On the exit date (or for every institution, while the stack still runs, at shutdown) | INNOSOM on-call | Take the final snapshot (`deploy/continuity-snapshot.sh --institution <slug>` or `--all`, reason `INSTITUTION_EXIT` or `PLATFORM_SHUTDOWN`). Retire the institution's keys. Produce the full export. |
| Same day | Platform admin | Deliver the export to the institution's named contact only (it holds personal data). Note the snapshot SHA-256 in the incident log and in the message to the institution. |
| Before publishing anything | Platform admin | Confirm `docs/dpia.md` has the entry for the published snapshot and the export (go-live requirement, ADR 0075). If not, stop here. |
| When the OpenTimestamps proof is complete (usually within a day) | INNOSOM on-call | Publish the snapshot's three files and `keys.json` to `continuity/<slug>/` in the public repository with a README holding the SHA-256; request a Software Heritage save and a Wayback Machine capture of `/i/:slug/keys.json`. Check one credential with `igaro-verify --status-snapshot ... --platform-keys ... --expect-sha256 <README value>` from the published copies. Only one final snapshot per institution exists; if the job refuses a second, do not work around it. |
| Exit: after the snapshot is signed, timestamped and checked | INNOSOM on-call, witnessed by the platform admin | **Destroy the institution's private-key envelopes** with the destruction procedure (ADR 0075 D12). Fill in the key-destruction record (time UTC, kids, where each copy was, how destroyed, who, witness, backups covered and their prune date). The API writes `institution.keys_destroyed` in the institution's audit chain. Send the record to the institution. |
| Shutdown: after the last final snapshot is signed, timestamped and checked, and every export is delivered | INNOSOM on-call, witnessed by the platform admin | **Destroy every institution key envelope, then `MASTER_KEY`, `AUDIT_HEAD_SIGNING_KEY`, `AUDIT_HEAD_WRAP_KEY`, `IP_HASH_KEY` and `DELIVERY_PAYLOAD_KEY`** in every place: the server env file, the password manager, any KMS, every database backup and off-server backup copy. Mark the platform head keys RETIRED in `platform-keys.json`. Publish the key-destruction record next to it. |
| For [N = 10] years | INNOSOM | Keep `/i/:slug/keys.json` answering (all keys RETIRED or COMPROMISED). |

Never publish or export a drill snapshot, never publish an export, and never publish anything with holder names, photos,
emails, external ids, salts or tokens. The key-destruction record never contains key material or tokens. If the platform
audit-head key may be compromised before shutdown, treat it as section 1 for the platform key: mark it COMPROMISED in
`platform-keys.json` (the CLI then refuses every snapshot it signed) and, while the data and a new key still exist, re-sign the
same final snapshot files under a new platform key: only the `.sig.json` changes, the snapshot bytes and their SHA-256 (and so
the README value and the one-final rule) stay the same. Record it in the incident log. After key
destruction this is no longer possible; the OpenTimestamps proofs and README fingerprints then identify the genuine lists.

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
