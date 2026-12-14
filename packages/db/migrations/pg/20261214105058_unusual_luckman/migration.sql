ALTER TABLE "run" ADD COLUMN "request_hash" text;--> statement-breakpoint
ALTER TABLE "run" ADD COLUMN "config_revision_id" uuid;--> statement-breakpoint
ALTER TABLE "run" ADD COLUMN "release_revision" integer;--> statement-breakpoint
ALTER TABLE "run" ADD COLUMN "inputs" jsonb;--> statement-breakpoint
ALTER TABLE "run" ADD COLUMN "reason" text;--> statement-breakpoint
ALTER TABLE "run" ADD COLUMN "approvals_required" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "run" ADD COLUMN "expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "run" ADD COLUMN "queued_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "run" ADD COLUMN "dispatch_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "run_release_action_number" ON "run" ("release_id","action_id","environment_id","release_revision","number" DESC NULLS LAST);