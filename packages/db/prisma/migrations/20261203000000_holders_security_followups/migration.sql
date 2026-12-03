-- T-085 (ADR 0059): holders security follow-ups.
-- M1: server-side idempotency and duplicate-job refusal for bulk jobs. Only hashes are stored (never the key itself).
-- L2: per-item delivery_pending flag, set in the item's transaction and cleared once the render and email jobs are queued.
-- L4: a holder with bulk records can never be deleted (the FK no longer cascades).
ALTER TABLE "bulk_jobs" ADD COLUMN "idempotency_key_hash" TEXT;
ALTER TABLE "bulk_jobs" ADD COLUMN "request_hash" TEXT;
ALTER TABLE "bulk_jobs" ADD CONSTRAINT "bulk_jobs_idem_hash_chk" CHECK ("idempotency_key_hash" IS NULL OR "idempotency_key_hash" ~ '^[0-9a-f]{64}$');
ALTER TABLE "bulk_jobs" ADD CONSTRAINT "bulk_jobs_request_hash_chk" CHECK ("request_hash" IS NULL OR "request_hash" ~ '^[0-9a-f]{64}$');
CREATE UNIQUE INDEX "bulk_jobs_institution_idem_key" ON "bulk_jobs" ("institution_id", "idempotency_key_hash") WHERE "idempotency_key_hash" IS NOT NULL;
CREATE INDEX "bulk_jobs_institution_request_idx" ON "bulk_jobs" ("institution_id", "request_hash") WHERE "request_hash" IS NOT NULL;

ALTER TABLE "bulk_job_items" ADD COLUMN "delivery_pending" BOOLEAN NOT NULL DEFAULT false;
GRANT UPDATE ("delivery_pending") ON "bulk_job_items" TO "igaro_app";

ALTER TABLE "bulk_job_items" DROP CONSTRAINT "bulk_job_items_holder_fkey";
ALTER TABLE "bulk_job_items" ADD CONSTRAINT "bulk_job_items_holder_fkey" FOREIGN KEY ("institution_id", "holder_id")
  REFERENCES "credential_holders"("institution_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;
