# ADR 0086: Re-sign command edge cases

Status: accepted (recommended option taken under the owner's standing permission). Extends ADR 0085 decision 3.

- A list whose `.sig.json` already names the current key is reported `already_resigned` (exit 0, nothing written) ONLY when the saved old signature `<name>.sig.<previous kid>.json` exists, parses, names `--previous-signer` and carries the register's `snapshotSha256` (T-134). Otherwise the result is `not_proven`, exit 1, nothing written, with the message "signed by the key this worker uses now; no earlier signature by <kid> was found: check --previous-signer and that the worker has the NEW key". This also covers a list first signed by the new key after rotation, which cannot be told apart safely. The proof is about where the saved file came from (its kid and SHA-256), not a cryptographic check of the old signature (the worker holds no old public key); the published signature is also verified under the current key, else `BAD_SIGNATURE_FILE`. With `--all` the other institutions are still processed, and the summary lists `not_proven` slugs apart from refusals.
- If the worker's current key is COMPROMISED in `AUDIT_HEAD_KEYS_META` (optional worker setting, same JSON and rules as the API), the command refuses (`SIGNER_COMPROMISED`) before reading or writing anything.
- `--all` skips institutions without a FINAL row; one refusal does not stop the others; exit 1 if any refused.
- An existing old-signature copy with different bytes is never overwritten (`BACKUP_CONFLICT`).
- The command runs as the worker login and needs no new grant.
- Former gap, closed by T-134: a mistyped `--previous-signer` while the worker still holds the leaked key no longer reports `already_resigned`. Checking one list with the verify CLI stays as a second safeguard, as the runbook says.
