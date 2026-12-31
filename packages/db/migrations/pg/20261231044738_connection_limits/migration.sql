ALTER TABLE "connection" ADD COLUMN "project_ids" jsonb;--> statement-breakpoint
ALTER TABLE "connection" ADD COLUMN "protected_only" boolean DEFAULT false NOT NULL;