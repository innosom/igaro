-- T-060 (ADR 0044): the card render job shows attribute labels, so it may read attribute_schema (display metadata,
-- not signed data). Column-level SELECT only; RLS applies unchanged.
GRANT SELECT ("attribute_schema") ON "credential_types" TO "igaro_worker";
