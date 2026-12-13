# ADR 0074: Public developer page /developers

Status: accepted (recommended options taken under the owner's standing permission)

## Decisions
1. Static page, no endpoint, no API keys; a drift test checks documented fields, statuses, exit codes, prefix and rate limits against the real code.
2. CLI install: `@igaro/verify-cli` is private, so the page says to clone the repo and build it (`CLI_INSTALL` in `apps/web/src/lib/developers.ts`).
3. Repo URL `https://github.com/innosom/igaro` (as already used in `shell.ts`).
4. `/developers` stays `noindex, nofollow` (global policy unchanged).
5. Rate limits documented as defaults; readers are told to rely on `Retry-After`.
6. Only public error codes documented: BAD_REQUEST, NOT_FOUND, RATE_LIMITED, INTERNAL.
7. Footer link on public pages only, not the dashboard.

## Follow-ups
- Owner to confirm `credential.json` exposing the full payload (incl. salt) to token holders is intended.
- docs/api.md should list `attributeLabels`; export a runtime `VERIFICATION_RESULTS` from core.
