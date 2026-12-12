# ADR 0072: Institution rename

Status: accepted (recommended option taken under the owner's standing permission)

- Only PLATFORM_ADMIN may rename (`PATCH /institutions/:id`, body `{name}` only); the slug never changes.
- The name is not in the signed payload, so no signature or schema change; existing credentials still verify.
- Rename and `institution.renamed` audit entry (old and new name) happen in one transaction; the card re-render is queued after commit as one scope-wide job (same mechanism as branding changes, ACTIVE credentials only). A queue failure is logged and does not undo the rename.
- Renaming to the current name is a no-op (no audit entry, no re-render).
- The old name is kept only in the audit log, shown in the platform detail History.
