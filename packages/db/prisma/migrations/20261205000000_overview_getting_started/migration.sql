-- T-093 (ADR 0064): overview endpoint.
-- 1. institutions.getting_started_dismissed_at: per-institution "Hide this" flag for the Getting started checklist.
--    Not signed data, never on cards or public pages.
ALTER TABLE "institutions" ADD COLUMN "getting_started_dismissed_at" TIMESTAMPTZ(6);
GRANT UPDATE ("getting_started_dismissed_at") ON "institutions" TO "igaro_app";

-- 2. credential_job_failures: one row per failed holder email or failed card render, so the overview can say "needs
--    your attention" without reading the job queue (failed jobs are deleted after 60 s there). Ids and timestamps
--    only: no recipient address, no token, no error text. resolved_at is set once a later attempt succeeds.
CREATE TABLE "credential_job_failures" (
  "id" UUID NOT NULL,
  "institution_id" UUID NOT NULL,
  "credential_id" UUID NOT NULL,
  "kind" TEXT NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "resolved_at" TIMESTAMPTZ(6),
  CONSTRAINT "credential_job_failures_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "credential_job_failures_institution_id_fkey" FOREIGN KEY ("institution_id")
    REFERENCES "institutions"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "credential_job_failures_credential_fkey" FOREIGN KEY ("institution_id", "credential_id")
    REFERENCES "credentials"("institution_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "credential_job_failures_kind_chk" CHECK ("kind" IN ('EMAIL', 'CARD'))
);
-- At most one open failure per credential and kind.
CREATE UNIQUE INDEX "credential_job_failures_open_key"
  ON "credential_job_failures" ("institution_id", "credential_id", "kind") WHERE "resolved_at" IS NULL;
CREATE INDEX "credential_job_failures_institution_id_created_at_idx"
  ON "credential_job_failures" ("institution_id", "created_at");

ALTER TABLE "credential_job_failures" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "credential_job_failures" FORCE ROW LEVEL SECURITY;
CREATE POLICY "credential_job_failures_tenant" ON "credential_job_failures" FOR ALL
  USING ("institution_id" = app_institution_id()) WITH CHECK ("institution_id" = app_institution_id());
CREATE POLICY "credential_job_failures_platform_read" ON "credential_job_failures" FOR SELECT USING (app_is_platform_admin());

GRANT SELECT, INSERT ON "credential_job_failures" TO "igaro_app";
GRANT UPDATE ("resolved_at") ON "credential_job_failures" TO "igaro_app";
