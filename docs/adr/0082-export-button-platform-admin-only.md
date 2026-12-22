# ADR 0082: Data export button is Platform Admin only (T-127)

Status: accepted (recommended option taken under the owner's standing permission, owner decision 2026-12-22; the owner can overrule it).

Builds on ADR 0075 D2 (delivery rule) and ADR 0080 (export API).

## Decision
1. The export has a screen only for the Platform Admin: a "Data export" card on `/dashboard/platform/institutions/:id`. It starts the
   export (after a confirm dialog that says the file holds personal data and goes only to the institution's named contact under the
   Data Processing Agreement), shows its state, and downloads it.
2. Institution admins get **no** export or download button. Settings (the Signing keys page) carries one line: "Need a full copy of
   your data? Ask iGARO and we will send an export to your named contact." This is the safest option: a stolen institution session
   cannot pull every holder's personal data, and the platform admin decides who the named contact is.
3. The API already enforces this (Platform Admin only, 403 otherwise); the web hiding is not the control.
4. The signed download URL is a bearer credential. The web asks for it only when "Download" is pressed, hands it straight to the
   browser's download, and never stores, shows or logs it.
5. The card remembers the last export id in `sessionStorage` (an id, not a secret) so a reload still shows the status. The API has no
   "list exports" route; if the owner wants a history, `igaro-api` would add one.

## Consequences
- An institution that needs its data asks iGARO; this costs a manual step by design.
- A later self-service option would need a new ADR, a named-contact check and an email-only delivery.
