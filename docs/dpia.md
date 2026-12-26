# Data protection impact assessment (pilot): DRAFT for legal review

**Status: DRAFT.** Written from `docs/threat-model.md`, the ADRs and the code, not by a lawyer. Every legal statement is
marked [to confirm with lawyer]. Nothing here is legal advice.

Roles (to confirm): the institution decides why and how its holders' data is used (controller); INNOSOM runs iGARO for
it (processor) under the draft DPA. [to confirm with lawyer]

## 1. What the system does

Institutions issue digital credentials to holders (students, members). Each credential is signed (Ed25519) and anyone with
the QR/URL can check it on a public page without logging in. Credentials can be suspended, revoked or reissued. No
blockchain, no holder accounts, no tracking in the MVP.

## 2. Data inventory

| Data | Whose | Where | Notes |
|---|---|---|---|
| Name, external id, attributes, photo | Holder | Holder row and signed payload (`igaro.credential.v1`); photo object in storage; photo SHA-256 in payload | Payload includes a random 256-bit salt. Photo EXIF is handled on upload. |
| Credential (number, type, dates, status, tokens) | Holder | Database, card PNG/PDF objects | Verification and holder tokens are stored only as hashes. |
| Holder email | Holder | Delivery job and sent mail | Job payloads are sealed and short-lived; emails already sent cannot be recalled. |
| Import rows and uploaded source file | Holder | `import_rows`, storage | No purge job yet (ADR 0033, 0060). |
| Admin name, email, password hash, sessions | Institution and platform admins | Database | Argon2id; session, invite and reset tokens stored as hashes. |
| Verification logs | Verifiers | `verification_logs` | Time, credential, result and a keyed hash of the IP (HMAC-SHA256, key held outside the database; ADR 0003). No raw IP. A `user_agent` string is also stored (browser text, rarely personal); whether to keep it is an open item. |
| Audit log | Admins, holders (ids) | Append-only, hash-chained per institution | Records who did what to which id; erasure uses fixed reason codes so new entries carry no personal data. |
| Backups | All of the above | Backup directory/offsite copy | Retention below. |

## 3. Purposes and legal bases

| Purpose | Legal basis |
|---|---|
| Issue and manage credentials for the institution | [to confirm with lawyer] (likely the institution's contract or legitimate interest) |
| Let third parties verify a credential publicly (name and photo shown) | [to confirm with lawyer] (holder agreed to the credential or legitimate interest of the institution) |
| Security: integrity checks, rate limits, audit log, ops alerts | [to confirm with lawyer] (legitimate interest) |
| Administrator accounts | [to confirm with lawyer] (contract) |

Data is used for these purposes only: no advertising, profiling, analytics beyond per-institution scan counts, or sale.

## 4. Retention as implemented

| Data | Retention today |
|---|---|
| Credentials, holders, audit log | Kept until erased on the institution's request (ADR 0069). Credentials are never deleted; erasure clears the personal fields and keeps a tombstone (hash, signature, status) so the credential shows as REVOKED or SUPERSEDED. |
| Verification logs | No purge job. **Open item.** |
| Import rows and uploaded files | No purge job (ADR 0060 suggests 30 days). **Open item.** |
| Queue jobs (mail, cards) | Deleted about 60 seconds after completion; bounded by token expiry. |
| Backups | Newest of each of the last 14 days plus the last 8 Sundays, so about 8 weeks (ADR 0046). Erased data can remain in backups until then; a restore re-applies newer erasures. |
| Sessions, invites, reset tokens | Expire; stored as hashes only. |

## 5. Risks and mitigations

Likelihood and impact: Low / Medium / High, before and after the mitigations that exist today.

| # | Risk | L / I | Mitigations in place | Residual |
|---|---|---|---|---|
| 1 | The public page shows name and photo to anyone holding the link | Medium / Medium | 128-bit unguessable token, nothing shown for NOT FOUND; per-IP and per-token rate limits; credential number never used for lookup; the QR holds only the token | The link can be shared or the card photographed. Holder can ask the institution to revoke or erase. |
| 2 | Signed data cannot be edited, so wrong or outdated data stays | Medium / Low | Corrections are reissues (old one SUPERSEDED); erasure removes the personal fields | Rights of rectification are met by reissue, not edit. [to confirm with lawyer] |
| 3 | Erasure conflicts with immutable records | Medium / Medium | Salted payload: after erasure the kept hash and signature cannot be tied to the person (threat model #10); tombstones only on REVOKED/SUPERSEDED; DB triggers stop un-erasing; hash-chained audit shows that it happened | Backups for about 8 weeks; emails and copies the holder or verifiers saved (an original credential.json still checks offline); free-text reasons typed before ADR 0069; photo hash in old audit entries. |
| 4 | Hashed IPs identify a verifier | Low / Low | Keyed HMAC, truncated, key outside the database; no raw IPs in any log | Whoever has the key and a candidate IP can confirm a match. Rotating the key breaks old correlation. |
| 5 | Signing-key theft allows forged credentials | Low / High | Private keys AES-256-GCM encrypted under a master key held outside the database; keys.json status (COMPROMISED) fails verification; ops alerts; incident runbook `docs/deploy/incident-response.md` | Single master key; no HSM or MFA in the MVP. |
| 6 | Stolen or malicious admin account reads or erases holders | Medium / High | Argon2id, login rate limiting, tenant isolation in the data layer plus Postgres RLS (cross-tenant returns 404), audit of every action, erasure needs password re-entry and rate limits | No MFA or SSO in the MVP; one admin sees all holders of their institution. |
| 7 | Personal data in backups or exports | Medium / High | Backups checksummed; restore refuses a bad backup; production file permissions documented | Backups are not encrypted by iGARO itself unless the owner does it. **Open item.** |
| 8 | Holder email and card delivery to the wrong person | Low / Medium | Holder page and delivery use separate holder token stored only as hash; short-lived jobs | Sent emails cannot be recalled. |
| 9 | Data leaves the EU/UK or reaches a sub-processor | Unknown | Self-hosted Postgres and S3-compatible storage; mail via the chosen SMTP provider | List of sub-processors and hosting region not yet fixed. **Open item.** |
| 10 | Children's data (students under 18) | Unknown | None specific | [to confirm with lawyer] consent and notice for minors. |

## 6. Holder rights, as the system supports them

- Access: the institution exports from the dashboard; the holder page shows the holder's own credential.
- Rectification: reissue.
- Erasure: ADR 0069 flow by the institution admin (not the platform admin).
- Objection or restriction: the institution suspends or revokes.
- Portability: credential.json and the card files. Only the holder can download credential.json (through the private holder link); a QR scan shows the public result only (owner decision 8, ADR 0091). The file holds the full signed details and the salt, so the holder page tells the holder to share it only with people they trust.
Requests go to the institution; INNOSOM helps as processor. [to confirm with lawyer]

## 7. Open items for the owner

1. Confirm controller/processor roles and sign the DPA (72-hour breach notice is in the draft) [to confirm with lawyer].
2. Choose the legal basis per purpose and write the privacy notice (must say erased data can remain in backups about 8 weeks).
3. Decide retention for verification logs (and whether to keep `user_agent`) and finished import rows/source files; schedule purge jobs (new plan task).
4. Decide on backup encryption and the hosting region; list sub-processors (hosting, email provider).
5. Rules for minors and for what photo and attributes may be shown publicly.
6. Fill in on-call and platform admin contacts in `docs/deploy/incident-response.md`.
7. Have a lawyer review this assessment, then re-check it after any change to what the public page shows or what is logged.
