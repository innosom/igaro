-- T-111 (ADR 0069 amendment 8): the worker deletes import source files (the uploaded CSV/ZIP, which hold holder data)
-- after a batch, in a daily sweep, and on holder erasure. It needs to find the batches and clear `source_key`.
-- Least privilege: column-level reads of ids, status and dates (no filename, no row data, no columns), one
-- UPDATE column, and the link from a batch to its credentials. RLS (app.institution_id) applies to igaro_worker unchanged.
GRANT SELECT ("id", "institution_id", "source_key", "status", "created_at") ON "import_batches" TO "igaro_worker";
GRANT UPDATE ("source_key") ON "import_batches" TO "igaro_worker";
GRANT SELECT ("institution_id", "batch_id", "credential_id") ON "import_rows" TO "igaro_worker";
