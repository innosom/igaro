# ADR 0062: Credential types are create-only (T-090)

Status: accepted. Owner decision, recorded in docs/plan.md.

## Decision
`PATCH /credential-types/:id` accepts `defaultGroupId` only. Any other property returns 400 `TYPE_NOT_EDITABLE`
("Credential types can't be changed after they are created. Create a new type instead."). A foreign or unknown type
is still 404, checked before the body. `DELETE` is unchanged (only when no credential uses the type).

## Consequences
- Supersedes the API behaviour of ADR 0036 and ADR 0044 (rename / label edits of unused types, 409 for used ones).
  The DB trigger that freezes a used type's name and labels stays as a backstop.
- Signed payloads are unaffected (types are outside the signed data).
- The `update()` rename/label guard in the repository is now unreachable through the API; it is kept deliberately
  for the Phase 2 versioned type editing (see the plan's Phase 2 backlog).
