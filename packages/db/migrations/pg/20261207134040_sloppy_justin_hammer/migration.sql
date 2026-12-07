CREATE TABLE "config_revision" (
	"id" uuid PRIMARY KEY,
	"org_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"number" integer,
	"status" text NOT NULL,
	"schema_version" integer NOT NULL,
	"document" jsonb NOT NULL,
	"document_hash" text,
	"base_revision_id" uuid,
	"draft_version" integer DEFAULT 1 NOT NULL,
	"change_summary" jsonb,
	"requires_approval" boolean DEFAULT false NOT NULL,
	"op_token" text,
	"author_id" text,
	"published_by" text,
	"published_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "config_revision_status_check" CHECK (status IN ('draft', 'pending_approval', 'published', 'superseded', 'discarded'))
);
--> statement-breakpoint
CREATE TABLE "project" (
	"id" uuid PRIMARY KEY,
	"org_id" uuid NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"icon" text,
	"color" text,
	"description" text,
	"published_revision_id" uuid,
	"revision_seq" integer DEFAULT 0 NOT NULL,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "project_action" (
	"project_id" uuid,
	"org_id" uuid NOT NULL,
	"revision_id" uuid NOT NULL,
	"action_id" text,
	"label" text NOT NULL,
	"style" text NOT NULL,
	"order_index" integer NOT NULL,
	"executor_kind" text NOT NULL,
	"connection_id" uuid,
	"environment_ids" jsonb NOT NULL,
	"release_type_ids" jsonb NOT NULL,
	"lock_scope" text NOT NULL,
	"lock_group" text NOT NULL,
	CONSTRAINT "project_action_pkey" PRIMARY KEY("project_id","action_id")
);
--> statement-breakpoint
CREATE TABLE "project_channel" (
	"project_id" uuid,
	"org_id" uuid NOT NULL,
	"revision_id" uuid NOT NULL,
	"channel_id" text,
	"kind" text NOT NULL,
	"connection_id" uuid,
	"target" text NOT NULL,
	"mode" text NOT NULL,
	CONSTRAINT "project_channel_pkey" PRIMARY KEY("project_id","channel_id"),
	CONSTRAINT "project_channel_mode_check" CHECK (mode IN ('app', 'webhook'))
);
--> statement-breakpoint
CREATE TABLE "project_connection_usage" (
	"project_id" uuid,
	"org_id" uuid NOT NULL,
	"revision_id" uuid NOT NULL,
	"connection_id" uuid NOT NULL,
	"path" text,
	CONSTRAINT "project_connection_usage_pkey" PRIMARY KEY("project_id","path")
);
--> statement-breakpoint
CREATE TABLE "project_environment" (
	"project_id" uuid,
	"org_id" uuid NOT NULL,
	"revision_id" uuid NOT NULL,
	"environment_id" text,
	"name" text NOT NULL,
	"order_index" integer NOT NULL,
	"color" text,
	"protected" boolean NOT NULL,
	CONSTRAINT "project_environment_pkey" PRIMARY KEY("project_id","environment_id")
);
--> statement-breakpoint
CREATE TABLE "project_release_type" (
	"project_id" uuid,
	"org_id" uuid NOT NULL,
	"revision_id" uuid NOT NULL,
	"release_type_id" text,
	"name" text NOT NULL,
	"source_kinds" jsonb NOT NULL,
	"tag_pattern" text NOT NULL,
	"tag_syntax" text NOT NULL,
	"version_scheme" text NOT NULL,
	CONSTRAINT "project_release_type_pkey" PRIMARY KEY("project_id","release_type_id")
);
--> statement-breakpoint
CREATE UNIQUE INDEX "config_revision_number" ON "config_revision" ("project_id","number");--> statement-breakpoint
CREATE UNIQUE INDEX "config_revision_one_open" ON "config_revision" ("project_id") WHERE status IN ('draft', 'pending_approval');--> statement-breakpoint
CREATE INDEX "config_revision_history" ON "config_revision" ("project_id","number" DESC NULLS LAST) WHERE number IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "project_org_slug" ON "project" ("org_id","slug");--> statement-breakpoint
CREATE INDEX "project_action_connection" ON "project_action" ("connection_id");--> statement-breakpoint
CREATE INDEX "project_channel_connection" ON "project_channel" ("connection_id");--> statement-breakpoint
CREATE INDEX "project_connection_usage_connection" ON "project_connection_usage" ("connection_id");--> statement-breakpoint
ALTER TABLE "config_revision" ADD CONSTRAINT "config_revision_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_action" ADD CONSTRAINT "project_action_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_channel" ADD CONSTRAINT "project_channel_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_connection_usage" ADD CONSTRAINT "project_connection_usage_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_environment" ADD CONSTRAINT "project_environment_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_release_type" ADD CONSTRAINT "project_release_type_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE CASCADE;