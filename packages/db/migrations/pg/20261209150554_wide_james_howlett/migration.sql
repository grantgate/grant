ALTER TABLE "config_revision" ADD COLUMN "editors" jsonb DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE "config_revision" ADD COLUMN "rejection" jsonb;--> statement-breakpoint
-- Revisions written before this column: their author is their only known editor (12 D-12.30).
UPDATE "config_revision" SET "editors" = jsonb_build_array("author_id") WHERE "author_id" IS NOT NULL;
