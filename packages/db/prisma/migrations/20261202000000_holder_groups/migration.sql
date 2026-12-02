-- T-082 (ADR 0056): holder groups, archived holders, default group per credential type, bulk jobs.
-- Groups are records of the institution only: nothing here is read by signing, verification, cards or public pages
-- (invariant 1). Signed payloads and credential status are untouched.

-- ---------------------------------------------------------------------------------------------------------------
-- 1. holder_groups
-- ---------------------------------------------------------------------------------------------------------------
CREATE TABLE "holder_groups" (
  "id" UUID NOT NULL,
  "institution_id" UUID NOT NULL,
  "name" TEXT NOT NULL,
  "colour" TEXT NOT NULL DEFAULT 'slate',
  "sort_order" INTEGER NOT NULL DEFAULT 0,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "holder_groups_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "holder_groups_institution_id_fkey" FOREIGN KEY ("institution_id")
    REFERENCES "institutions"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "holder_groups_name_chk" CHECK (char_length("name") BETWEEN 1 AND 60),
  CONSTRAINT "holder_groups_colour_chk"
    CHECK ("colour" IN ('slate', 'blue', 'teal', 'green', 'amber', 'orange', 'red', 'violet'))
);
CREATE UNIQUE INDEX "holder_groups_institution_id_id_key" ON "holder_groups" ("institution_id", "id");
-- Names are unique per institution, case-insensitively.
CREATE UNIQUE INDEX "holder_groups_institution_id_lower_name_key" ON "holder_groups" ("institution_id", lower("name"));
CREATE INDEX "holder_groups_institution_id_sort_order_idx" ON "holder_groups" ("institution_id", "sort_order", "created_at");

-- ---------------------------------------------------------------------------------------------------------------
-- 2. holders.group_id / archived_at, credential_types.default_group_id
--    The composite foreign keys keep a group in the holder's own institution at the database level. ON DELETE SET NULL
--    (group_id) nulls only the group column (the institution id is NOT NULL); needs PostgreSQL 15+.
-- ---------------------------------------------------------------------------------------------------------------
ALTER TABLE "credential_holders"
  ADD COLUMN "group_id" UUID,
  ADD COLUMN "archived_at" TIMESTAMPTZ(6);
ALTER TABLE "credential_holders"
  ADD CONSTRAINT "credential_holders_group_fkey" FOREIGN KEY ("institution_id", "group_id")
    REFERENCES "holder_groups"("institution_id", "id") ON DELETE SET NULL ("group_id") ON UPDATE RESTRICT;
CREATE INDEX "credential_holders_institution_id_group_id_idx" ON "credential_holders" ("institution_id", "group_id");
CREATE INDEX "credential_holders_institution_id_archived_at_idx" ON "credential_holders" ("institution_id", "archived_at");

ALTER TABLE "credential_types" ADD COLUMN "default_group_id" UUID;
ALTER TABLE "credential_types"
  ADD CONSTRAINT "credential_types_default_group_fkey" FOREIGN KEY ("institution_id", "default_group_id")
    REFERENCES "holder_groups"("institution_id", "id") ON DELETE SET NULL ("default_group_id") ON UPDATE RESTRICT;

-- ---------------------------------------------------------------------------------------------------------------
-- 3. Bulk jobs. The API creates a job and its items; the worker (T-083) drives it through the internal API (it never
--    signs and never writes these tables). Job data holds ids, fixed codes and the shared issue parameters only:
--    never a token, salt or key.
-- ---------------------------------------------------------------------------------------------------------------
CREATE TABLE "bulk_jobs" (
  "id" UUID NOT NULL,
  "institution_id" UUID NOT NULL,
  "kind" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "params" JSONB NOT NULL DEFAULT '{}',
  "total" INTEGER NOT NULL,
  "created_by" UUID,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "started_at" TIMESTAMPTZ(6),
  "completed_at" TIMESTAMPTZ(6),
  CONSTRAINT "bulk_jobs_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "bulk_jobs_institution_id_fkey" FOREIGN KEY ("institution_id")
    REFERENCES "institutions"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "bulk_jobs_kind_chk" CHECK ("kind" IN ('ISSUE', 'NEW_LINKS')),
  CONSTRAINT "bulk_jobs_status_chk" CHECK ("status" IN ('PENDING', 'RUNNING', 'COMPLETED', 'FAILED')),
  CONSTRAINT "bulk_jobs_total_chk" CHECK ("total" BETWEEN 1 AND 1000)
);
CREATE UNIQUE INDEX "bulk_jobs_institution_id_id_key" ON "bulk_jobs" ("institution_id", "id");
CREATE INDEX "bulk_jobs_institution_id_created_at_idx" ON "bulk_jobs" ("institution_id", "created_at" DESC);

CREATE TABLE "bulk_job_items" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "job_id" UUID NOT NULL,
  "institution_id" UUID NOT NULL,
  "holder_id" UUID NOT NULL,
  "position" INTEGER NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "reason_code" TEXT,
  "credential_id" UUID,
  "links_sent" INTEGER NOT NULL DEFAULT 0,
  "processed_at" TIMESTAMPTZ(6),
  CONSTRAINT "bulk_job_items_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "bulk_job_items_job_id_holder_id_key" UNIQUE ("job_id", "holder_id"),
  CONSTRAINT "bulk_job_items_job_fkey" FOREIGN KEY ("institution_id", "job_id")
    REFERENCES "bulk_jobs"("institution_id", "id") ON DELETE CASCADE ON UPDATE RESTRICT,
  CONSTRAINT "bulk_job_items_holder_fkey" FOREIGN KEY ("institution_id", "holder_id")
    REFERENCES "credential_holders"("institution_id", "id") ON DELETE CASCADE ON UPDATE RESTRICT,
  CONSTRAINT "bulk_job_items_status_chk" CHECK ("status" IN ('PENDING', 'DONE', 'SKIPPED', 'FAILED')),
  CONSTRAINT "bulk_job_items_reason_chk" CHECK ("reason_code" IS NULL OR "reason_code" ~ '^[A-Z][A-Z0-9_]{1,59}$')
);
CREATE INDEX "bulk_job_items_job_id_position_idx" ON "bulk_job_items" ("job_id", "position");

-- ---------------------------------------------------------------------------------------------------------------
-- 4. Row level security: tenant full access, platform read only (same shape as design_assets).
-- ---------------------------------------------------------------------------------------------------------------
ALTER TABLE "holder_groups" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "holder_groups" FORCE ROW LEVEL SECURITY;
ALTER TABLE "bulk_jobs" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "bulk_jobs" FORCE ROW LEVEL SECURITY;
ALTER TABLE "bulk_job_items" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "bulk_job_items" FORCE ROW LEVEL SECURITY;

CREATE POLICY "holder_groups_tenant" ON "holder_groups" FOR ALL
  USING ("institution_id" = app_institution_id()) WITH CHECK ("institution_id" = app_institution_id());
CREATE POLICY "holder_groups_platform_read" ON "holder_groups" FOR SELECT USING (app_is_platform_admin());
CREATE POLICY "bulk_jobs_tenant" ON "bulk_jobs" FOR ALL
  USING ("institution_id" = app_institution_id()) WITH CHECK ("institution_id" = app_institution_id());
CREATE POLICY "bulk_jobs_platform_read" ON "bulk_jobs" FOR SELECT USING (app_is_platform_admin());
CREATE POLICY "bulk_job_items_tenant" ON "bulk_job_items" FOR ALL
  USING ("institution_id" = app_institution_id()) WITH CHECK ("institution_id" = app_institution_id());
CREATE POLICY "bulk_job_items_platform_read" ON "bulk_job_items" FOR SELECT USING (app_is_platform_admin());

-- ---------------------------------------------------------------------------------------------------------------
-- 5. Grants (least privilege; tables are created without PUBLIC grants). No grant to igaro_worker: the worker works
--    through the service-authenticated internal API.
-- ---------------------------------------------------------------------------------------------------------------
GRANT SELECT, INSERT, DELETE ON "holder_groups" TO "igaro_app";
GRANT UPDATE ("name", "colour", "sort_order") ON "holder_groups" TO "igaro_app";
GRANT UPDATE ("group_id", "archived_at") ON "credential_holders" TO "igaro_app";
GRANT UPDATE ("default_group_id") ON "credential_types" TO "igaro_app";
GRANT SELECT, INSERT ON "bulk_jobs" TO "igaro_app";
GRANT UPDATE ("status", "started_at", "completed_at") ON "bulk_jobs" TO "igaro_app";
GRANT SELECT, INSERT ON "bulk_job_items" TO "igaro_app";
GRANT UPDATE ("status", "reason_code", "credential_id", "links_sent", "processed_at") ON "bulk_job_items" TO "igaro_app";
