# ADR 0048: Branded transactional mail (T-066)

Status: accepted (recommended option taken under the owner's standing permission)

## Decision
Invite, password-reset and holder-delivery mail share one layout (`apps/worker/src/mail-layout.ts`): inline styles only,
institution name and colours in the header, logo attached inline by CID, always a plain-text part.
Nothing remote: no tracking pixel, no remote image, font or CSS. Each mail has exactly one link, built from `WEB_BASE_URL`.

## Decisions taken
- Branding is read by the worker under RLS (`app.institution_id` from the sealed job) and degrades to the iGARO default look on any failure; a mail is never held back for branding.
- Password-reset jobs carry no institution, so they use the iGARO default look (adding it would put more data in the job).
- Only PNG/JPEG logos, max 512 KiB, only from the institution's own `institutions/<id>/logo/<simple-name>` key. WebP is dropped (poor mail client support).
- Colours pass `safeColor` (strict hex); the name is stripped of control/bidi characters and escaped. Dots in the name get a zero-width space entity so clients do not auto-link it.

## Follow-ups
Strip metadata from logos at upload (API); log a data-free warning when branding is unavailable; close the extra brand pool on shutdown.
