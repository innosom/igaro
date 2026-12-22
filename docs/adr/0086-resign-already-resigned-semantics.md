# ADR 0086: Re-sign command edge cases

Status: accepted (recommended option taken under the owner's standing permission). Extends ADR 0085 decision 3.

- A list whose `.sig.json` already names the current key is reported `already_resigned`, exit 0, nothing written (safe retries).
- `--all` skips institutions without a FINAL row; one refusal does not stop the others; exit 1 if any refused.
- An existing old-signature copy with different bytes is never overwritten (`BACKUP_CONFLICT`).
- The command runs as the worker login and needs no new grant.
- Known gap (follow-up): a mistyped `--previous-signer` while the worker still holds the leaked key reports `already_resigned`. Operators must check one list with the verify CLI, as the runbook says.
