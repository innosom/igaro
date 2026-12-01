-- T-075 (ADR 0052): institution branding studio. Theme columns, design assets, versioned card designs and previews.
-- Branding never touches signed data: nothing here is read by signing or verification (invariant 1).

-- ---------------------------------------------------------------------------------------------------------------
-- 1. Enums
-- ---------------------------------------------------------------------------------------------------------------
CREATE TYPE "design_asset_purpose" AS ENUM ('LOGO', 'LOGO_DARK', 'BACKGROUND');
CREATE TYPE "design_canvas" AS ENUM ('CR80_LANDSCAPE', 'CR80_PORTRAIT', 'A4_LANDSCAPE', 'A4_PORTRAIT');
CREATE TYPE "design_source_type" AS ENUM ('PNG', 'JPEG', 'WEBP', 'SVG', 'PDF');
CREATE TYPE "design_asset_status" AS ENUM ('PROCESSING', 'READY', 'REJECTED');
CREATE TYPE "card_design_status" AS ENUM ('DRAFT', 'PUBLISHED', 'ARCHIVED');
CREATE TYPE "card_preview_status" AS ENUM ('PENDING', 'READY', 'FAILED');

-- ---------------------------------------------------------------------------------------------------------------
-- 2. Institution theme. Existing rows keep primary/secondary; the new fields default from today's values (ADR 0052 (a)):
--    accent = primary, text = secondary if it reaches 4.5:1 on white else #111111, background = white.
-- ---------------------------------------------------------------------------------------------------------------
ALTER TABLE "institutions"
  ADD COLUMN "accent_color" TEXT,
  ADD COLUMN "text_color" TEXT,
  ADD COLUMN "background_color" TEXT,
  ADD COLUMN "heading_font" TEXT NOT NULL DEFAULT 'noto-sans',
  ADD COLUMN "body_font" TEXT NOT NULL DEFAULT 'noto-sans',
  ADD COLUMN "logo_dark_key" TEXT;

-- Throw-away helpers (dropped below): WCAG 2.x relative luminance on 8-bit sRGB.
CREATE FUNCTION "igaro_tmp_channel"(v integer) RETURNS double precision LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN v / 255.0 <= 0.03928 THEN (v / 255.0) / 12.92 ELSE power(((v / 255.0) + 0.055) / 1.055, 2.4) END
$$;
CREATE FUNCTION "igaro_tmp_luminance"(hex text) RETURNS double precision LANGUAGE sql IMMUTABLE AS $$
  SELECT 0.2126 * igaro_tmp_channel(('x' || substr(hex, 2, 2))::bit(8)::int)
       + 0.7152 * igaro_tmp_channel(('x' || substr(hex, 4, 2))::bit(8)::int)
       + 0.0722 * igaro_tmp_channel(('x' || substr(hex, 6, 2))::bit(8)::int)
$$;

UPDATE "institutions" SET
  "accent_color" = lower("primary_color"),
  "text_color" = CASE
    WHEN 1.05 / (igaro_tmp_luminance(lower("secondary_color")) + 0.05) >= 4.5 THEN lower("secondary_color")
    ELSE '#111111' END,
  "background_color" = '#ffffff';

DROP FUNCTION "igaro_tmp_luminance"(text);
DROP FUNCTION "igaro_tmp_channel"(integer);

ALTER TABLE "institutions"
  ALTER COLUMN "accent_color" SET NOT NULL, ALTER COLUMN "accent_color" SET DEFAULT '#1d4ed8',
  ALTER COLUMN "text_color" SET NOT NULL, ALTER COLUMN "text_color" SET DEFAULT '#0f172a',
  ALTER COLUMN "background_color" SET NOT NULL, ALTER COLUMN "background_color" SET DEFAULT '#ffffff';

ALTER TABLE "institutions"
  ADD CONSTRAINT "institutions_accent_color_chk" CHECK ("accent_color" ~ '^#[0-9a-f]{6}$'),
  ADD CONSTRAINT "institutions_text_color_chk" CHECK ("text_color" ~ '^#[0-9a-f]{6}$'),
  ADD CONSTRAINT "institutions_background_color_chk" CHECK ("background_color" ~ '^#[0-9a-f]{6}$'),
  ADD CONSTRAINT "institutions_heading_font_chk" CHECK ("heading_font" IN
    ('montserrat', 'inter', 'roboto', 'lato', 'open-sans', 'poppins', 'noto-sans', 'merriweather', 'playfair-display', 'amiri')),
  ADD CONSTRAINT "institutions_body_font_chk" CHECK ("body_font" IN
    ('montserrat', 'inter', 'roboto', 'lato', 'open-sans', 'poppins', 'noto-sans', 'merriweather', 'playfair-display', 'amiri'));

GRANT UPDATE ("accent_color", "text_color", "background_color", "heading_font", "body_font", "logo_dark_key")
  ON "institutions" TO "igaro_app";

-- ---------------------------------------------------------------------------------------------------------------
-- 3. design_assets: uploaded logos and backgrounds. The API inserts PROCESSING rows; the worker (T-076) processes them.
-- ---------------------------------------------------------------------------------------------------------------
CREATE TABLE "design_assets" (
  "id" UUID NOT NULL,
  "institution_id" UUID NOT NULL,
  "purpose" "design_asset_purpose" NOT NULL,
  "canvas" "design_canvas",
  "source_type" "design_source_type" NOT NULL,
  "status" "design_asset_status" NOT NULL DEFAULT 'PROCESSING',
  "rejection_code" TEXT,
  "original_filename" TEXT,
  "width_px" INTEGER,
  "height_px" INTEGER,
  "sha256" CHAR(64),
  "output_key" TEXT,
  "luminance_grid" JSONB,
  "created_by" UUID,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "processed_at" TIMESTAMPTZ(6),
  CONSTRAINT "design_assets_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "design_assets_institution_id_fkey" FOREIGN KEY ("institution_id")
    REFERENCES "institutions"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "design_assets_canvas_chk" CHECK (("purpose" = 'BACKGROUND') = ("canvas" IS NOT NULL)),
  CONSTRAINT "design_assets_pdf_chk" CHECK ("source_type" <> 'PDF' OR "purpose" = 'BACKGROUND'),
  CONSTRAINT "design_assets_filename_chk" CHECK ("original_filename" IS NULL OR char_length("original_filename") <= 200),
  CONSTRAINT "design_assets_sha256_chk" CHECK ("sha256" IS NULL OR "sha256" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "design_assets_rejection_chk" CHECK (
    ("status" = 'REJECTED') = ("rejection_code" IS NOT NULL)
    AND ("rejection_code" IS NULL OR "rejection_code" IN ('IMAGE_INVALID', 'IMAGE_TOO_LARGE', 'SVG_INVALID', 'SVG_UNSAFE',
      'PDF_INVALID', 'PDF_ENCRYPTED', 'PDF_TOO_COMPLEX', 'ASSET_CONTAINS_QR'))),
  CONSTRAINT "design_assets_ready_chk" CHECK ("status" <> 'READY' OR ("output_key" IS NOT NULL AND "sha256" IS NOT NULL))
);
CREATE INDEX "design_assets_institution_id_created_at_idx" ON "design_assets" ("institution_id", "created_at" DESC, "id" DESC);
CREATE INDEX "design_assets_institution_id_status_idx" ON "design_assets" ("institution_id", "status");

-- ---------------------------------------------------------------------------------------------------------------
-- 4. card_designs: versioned templates per slot (institution, kind[, credential type]).
-- ---------------------------------------------------------------------------------------------------------------
CREATE TABLE "card_designs" (
  "id" UUID NOT NULL,
  "institution_id" UUID NOT NULL,
  "kind" "credential_kind" NOT NULL,
  "credential_type_id" UUID,
  "version" INTEGER NOT NULL,
  "status" "card_design_status" NOT NULL DEFAULT 'DRAFT',
  "revision" INTEGER NOT NULL DEFAULT 1,
  "template" JSONB NOT NULL,
  "template_sha256" CHAR(64) NOT NULL,
  "created_by" UUID,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "published_by" UUID,
  "published_at" TIMESTAMPTZ(6),
  "archived_at" TIMESTAMPTZ(6),
  CONSTRAINT "card_designs_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "card_designs_institution_id_fkey" FOREIGN KEY ("institution_id")
    REFERENCES "institutions"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  -- Composite FK: a design cannot point at another tenant's credential type (not checked when the type is NULL).
  CONSTRAINT "card_designs_type_fkey" FOREIGN KEY ("institution_id", "credential_type_id")
    REFERENCES "credential_types"("institution_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "card_designs_version_chk" CHECK ("version" >= 1 AND "revision" >= 1),
  CONSTRAINT "card_designs_sha256_chk" CHECK ("template_sha256" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "card_designs_template_size_chk" CHECK (octet_length("template"::text) <= 65536),
  CONSTRAINT "card_designs_published_chk" CHECK (("status" = 'DRAFT') = ("published_at" IS NULL)),
  CONSTRAINT "card_designs_archived_chk" CHECK (("status" = 'ARCHIVED') = ("archived_at" IS NOT NULL))
);
-- One slot = (institution, kind, type or the nil uuid). At most one DRAFT and one PUBLISHED per slot; versions are unique.
CREATE UNIQUE INDEX "card_designs_one_draft_per_slot"
  ON "card_designs" ("institution_id", "kind", COALESCE("credential_type_id", '00000000-0000-0000-0000-000000000000'::uuid))
  WHERE "status" = 'DRAFT';
CREATE UNIQUE INDEX "card_designs_one_published_per_slot"
  ON "card_designs" ("institution_id", "kind", COALESCE("credential_type_id", '00000000-0000-0000-0000-000000000000'::uuid))
  WHERE "status" = 'PUBLISHED';
CREATE UNIQUE INDEX "card_designs_slot_version_key"
  ON "card_designs" ("institution_id", "kind", COALESCE("credential_type_id", '00000000-0000-0000-0000-000000000000'::uuid), "version");
CREATE INDEX "card_designs_institution_id_created_at_idx" ON "card_designs" ("institution_id", "created_at" DESC, "id" DESC);

-- PUBLISHED and ARCHIVED rows are immutable except PUBLISHED -> ARCHIVED (and DRAFT -> PUBLISHED with the same template).
-- Only DRAFT rows may be deleted. Identity columns never change.
CREATE FUNCTION "igaro_guard_card_design"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD."status" <> 'DRAFT' THEN
      RAISE EXCEPTION 'only draft card designs can be deleted' USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN OLD;
  END IF;
  IF NEW."id" IS DISTINCT FROM OLD."id"
     OR NEW."institution_id" IS DISTINCT FROM OLD."institution_id"
     OR NEW."kind" IS DISTINCT FROM OLD."kind"
     OR NEW."credential_type_id" IS DISTINCT FROM OLD."credential_type_id"
     OR NEW."version" IS DISTINCT FROM OLD."version"
     OR NEW."created_by" IS DISTINCT FROM OLD."created_by"
     OR NEW."created_at" IS DISTINCT FROM OLD."created_at" THEN
    RAISE EXCEPTION 'card design identity is immutable' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD."status" = 'DRAFT' THEN
    IF NEW."status" = 'DRAFT' THEN
      RETURN NEW;
    ELSIF NEW."status" = 'PUBLISHED' THEN
      IF NEW."template" IS DISTINCT FROM OLD."template" OR NEW."template_sha256" IS DISTINCT FROM OLD."template_sha256" THEN
        RAISE EXCEPTION 'the template cannot change while publishing' USING ERRCODE = 'check_violation';
      END IF;
      RETURN NEW;
    END IF;
  ELSIF OLD."status" = 'PUBLISHED' AND NEW."status" = 'ARCHIVED' THEN
    IF NEW."template" IS DISTINCT FROM OLD."template"
       OR NEW."template_sha256" IS DISTINCT FROM OLD."template_sha256"
       OR NEW."revision" IS DISTINCT FROM OLD."revision"
       OR NEW."published_by" IS DISTINCT FROM OLD."published_by"
       OR NEW."published_at" IS DISTINCT FROM OLD."published_at" THEN
      RAISE EXCEPTION 'a published card design cannot be edited' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'published and archived card designs are immutable' USING ERRCODE = 'check_violation';
END;
$$;

DO $$
BEGIN
  EXECUTE format(
    'ALTER FUNCTION %I.%I() SET search_path = pg_catalog, %I, pg_temp',
    current_schema(), 'igaro_guard_card_design', current_schema()
  );
END
$$;

CREATE TRIGGER "card_designs_guard_trg"
  BEFORE UPDATE OR DELETE ON "card_designs"
  FOR EACH ROW EXECUTE FUNCTION "igaro_guard_card_design"();

-- ---------------------------------------------------------------------------------------------------------------
-- 5. card_design_previews: the template to render with sample data (kept out of the job payload). Deleted after 1 hour.
-- ---------------------------------------------------------------------------------------------------------------
CREATE TABLE "card_design_previews" (
  "id" UUID NOT NULL,
  "institution_id" UUID NOT NULL,
  "kind" "credential_kind" NOT NULL,
  "credential_type_id" UUID,
  "template" JSONB NOT NULL,
  "status" "card_preview_status" NOT NULL DEFAULT 'PENDING',
  "warnings" JSONB NOT NULL DEFAULT '[]',
  "created_by" UUID,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expires_at" TIMESTAMPTZ(6) NOT NULL DEFAULT (CURRENT_TIMESTAMP + interval '1 hour'),
  CONSTRAINT "card_design_previews_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "card_design_previews_institution_id_fkey" FOREIGN KEY ("institution_id")
    REFERENCES "institutions"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "card_design_previews_type_fkey" FOREIGN KEY ("institution_id", "credential_type_id")
    REFERENCES "credential_types"("institution_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "card_design_previews_template_size_chk" CHECK (octet_length("template"::text) <= 65536)
);
CREATE INDEX "card_design_previews_institution_id_created_at_idx" ON "card_design_previews" ("institution_id", "created_at");
CREATE INDEX "card_design_previews_expires_at_idx" ON "card_design_previews" ("expires_at");

-- ---------------------------------------------------------------------------------------------------------------
-- 6. Row level security: tenant full access, platform read only (same shape as credential_types).
-- ---------------------------------------------------------------------------------------------------------------
ALTER TABLE "design_assets" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "design_assets" FORCE ROW LEVEL SECURITY;
ALTER TABLE "card_designs" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "card_designs" FORCE ROW LEVEL SECURITY;
ALTER TABLE "card_design_previews" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "card_design_previews" FORCE ROW LEVEL SECURITY;

CREATE POLICY "design_assets_tenant" ON "design_assets" FOR ALL
  USING ("institution_id" = app_institution_id()) WITH CHECK ("institution_id" = app_institution_id());
CREATE POLICY "design_assets_platform_read" ON "design_assets" FOR SELECT USING (app_is_platform_admin());
CREATE POLICY "card_designs_tenant" ON "card_designs" FOR ALL
  USING ("institution_id" = app_institution_id()) WITH CHECK ("institution_id" = app_institution_id());
CREATE POLICY "card_designs_platform_read" ON "card_designs" FOR SELECT USING (app_is_platform_admin());
CREATE POLICY "card_design_previews_tenant" ON "card_design_previews" FOR ALL
  USING ("institution_id" = app_institution_id()) WITH CHECK ("institution_id" = app_institution_id());
CREATE POLICY "card_design_previews_platform_read" ON "card_design_previews" FOR SELECT USING (app_is_platform_admin());

-- ---------------------------------------------------------------------------------------------------------------
-- 7. Grants (least privilege). Tables are created without PUBLIC grants.
-- ---------------------------------------------------------------------------------------------------------------
GRANT SELECT, INSERT, DELETE ON "design_assets" TO "igaro_app";
GRANT SELECT, INSERT, DELETE ON "card_designs" TO "igaro_app";
GRANT UPDATE ("status", "revision", "template", "template_sha256", "updated_at", "published_by", "published_at", "archived_at")
  ON "card_designs" TO "igaro_app";
-- The API may mark a preview FAILED when its job cannot be queued; the worker sets READY/FAILED after rendering.
GRANT SELECT, INSERT ON "card_design_previews" TO "igaro_app";
GRANT UPDATE ("status") ON "card_design_previews" TO "igaro_app";

-- Worker: the asset job (T-076) reads what it must process and writes only status and output columns; the render jobs
-- (T-077) read published designs; the preview job reads the template, flips the status and deletes expired rows.
GRANT SELECT ("id", "institution_id", "purpose", "canvas", "source_type", "status", "output_key", "luminance_grid", "width_px", "height_px")
  ON "design_assets" TO "igaro_worker";
GRANT UPDATE ("status", "rejection_code", "width_px", "height_px", "sha256", "output_key", "luminance_grid", "processed_at")
  ON "design_assets" TO "igaro_worker";
GRANT SELECT ON "card_designs" TO "igaro_worker";
GRANT SELECT, DELETE ON "card_design_previews" TO "igaro_worker";
GRANT UPDATE ("status") ON "card_design_previews" TO "igaro_worker";
