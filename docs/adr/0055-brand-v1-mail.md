# ADR 0055: iGARO brand v1.0 in outgoing mail (T-081)

Status: accepted. Recommended options taken under the owner's standing permission where T-081 left detail open.
No change to the signed payload, tokens, API or any invariant.

## What was built
- Platform mail (invite, password reset, ops alert) uses `wrapPlatformHtml`: full-colour lockup, Ink text on Paper, an Amber
  button with an Ink label, Inter/Arial font stack. The lockup is `docs/brand/v1.0/01-logo/horizontal/png/igaro-horizontal-full-colour-600px.png`,
  embedded as base64 in `apps/worker/src/igaro-logo-png.ts` and sent as an inline CID attachment. No remote image, font or CSS.
- Holder delivery mail keeps the institution's own header, colours and logo. Its footer gains the small iGARO lockup (CID).
- Ops alert mail gains an HTML part (all values escaped) next to the plain-text one; the text content is unchanged.

## Decisions
### D1. Invite mail drops the institution's branding
T-081 calls the invite a platform email. It is sent to a new administrator on behalf of iGARO, so it is iGARO-branded. The
`brand` dependency of the account-mail handler is now ignored (kept optional so callers still compile). Safer: fewer
institution-controlled values (name, colours, logo) reach this mail.
### D2. Logo is embedded in code, not read from `docs/` at runtime
The worker image does not ship `docs/`. A 21 KB generated module avoids a path dependency. If the brand file changes, regenerate it
(base64 of the PNG above).
### D3. Card and certificate renderers unchanged
They draw no iGARO mark (only the institution's design and the QR), so there was nothing to swap and no layout changes.
