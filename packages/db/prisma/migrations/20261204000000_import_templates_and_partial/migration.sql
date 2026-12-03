-- T-086 (ADR 0060): partial import, problems file and import history.
-- SKIPPED rows are rows the admin chose not to import (rowsToImport = "ready"); they stay recorded with their problem text.
ALTER TYPE "import_row_status" ADD VALUE IF NOT EXISTS 'SKIPPED';
-- The original cells of every row (exactly as read from the file) so a problems file can be rebuilt without the source.
ALTER TABLE "import_rows" ADD COLUMN "original" JSONB;
-- The original header cells, and how many rows were skipped at start.
ALTER TABLE "import_batches" ADD COLUMN "columns" JSONB;
ALTER TABLE "import_batches" ADD COLUMN "skipped_rows" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "import_batches" ADD CONSTRAINT "import_batches_skipped_rows_chk" CHECK ("skipped_rows" >= 0);
-- "original" is cleared when a row imports successfully (data minimisation), so the app role may update it.
GRANT UPDATE ("original") ON "import_rows" TO "igaro_app";
