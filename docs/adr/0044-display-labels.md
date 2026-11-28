# ADR 0044: Human labels for credential type and attributes

Status: accepted (recommended option taken under the owner's standing permission). Source: T-060. Refines ADR 0036.

## Context
Cards, the dashboard detail and the verification page showed raw attribute keys (`yearOfStudy`) and the type code
(`STAFF_ID`). People read these pages; labels and the type name live in `credential_types` (outside the signed payload).

## Decision
- Attribute labels come from the type's `attribute_schema`; a key with no label is shown as is. Used by the card render
  (worker), the dashboard detail and the public verify page (`attributeLabels` map in `GET /verify/:token`).
- The verify response returns `type.name` from the type row only when the row's code equals the SIGNED `credentialType`;
  otherwise it falls back to the signed code. `type.code` stays the signed code. Renaming a type that has credentials stays
  refused (ADR 0036), so the name cannot drift under issued credentials. Labels are display only: integrity and status
  checks are unchanged and nothing here enters the signed payload.
- Freeze (security review H1/M1): while any credential uses a type, its `name` and every existing attribute key's label
  cannot change (API: row lock + 409 `TYPE_HAS_CREDENTIALS`; DB: trigger `igaro_freeze_type_display`, migration
  20261130000001). New attribute keys may still be added. Residual: a credential issued in the same instant as a rename
  could pass the trigger's check (no lock conflict with the FK key-share); the API row lock narrows it.
- The worker grant is column-level SELECT on `attribute_schema` only (migration 20261130000000).
- Labels are escaped on the card (esc) and rendered as React text elsewhere; own-key lookups only (no prototype keys).
- The holder page already showed the type name.
