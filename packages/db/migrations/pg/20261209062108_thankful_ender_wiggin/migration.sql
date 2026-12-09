CREATE TABLE "release" (
	"id" uuid PRIMARY KEY,
	"org_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"release_type_id" text NOT NULL,
	"tag" text NOT NULL,
	"version" jsonb NOT NULL,
	"version_sort" text COLLATE "C" NOT NULL,
	"commit_sha" text,
	"ref" text,
	"url" text,
	"status" text NOT NULL,
	"source" text NOT NULL,
	"fields" jsonb DEFAULT '{}' NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"config_revision_id" uuid NOT NULL,
	"changes_count" integer DEFAULT 0 NOT NULL,
	"authors" jsonb DEFAULT '[]' NOT NULL,
	"announced_by" text NOT NULL,
	"superseded_by" uuid,
	"op_token" text,
	"row_version" integer DEFAULT 1 NOT NULL,
	"build_pending" boolean DEFAULT false NOT NULL,
	"build_attempt" integer,
	"enriched_at" timestamp with time zone,
	"ready_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "release_status_check" CHECK (status IN ('building', 'ready', 'failed', 'superseded', 'withdrawn')),
	CONSTRAINT "release_source_check" CHECK (source IN ('api', 'scm_tag', 'scm_release', 'ci_run', 'manual')),
	CONSTRAINT "release_build_attempt_positive" CHECK (build_attempt IS NULL OR build_attempt >= 1)
);
--> statement-breakpoint
CREATE TABLE "release_event" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "release_event_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"org_id" uuid NOT NULL,
	"release_id" uuid NOT NULL,
	"type" text NOT NULL,
	"payload" jsonb DEFAULT '{}' NOT NULL,
	"actor" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "release_event_type_check" CHECK (type IN ('announced', 'reannounced', 'enriched', 'failed', 'superseded', 'restored', 'withdrawn', 'fields_updated'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "release_project_type_tag" ON "release" ("project_id","release_type_id","tag");--> statement-breakpoint
CREATE INDEX "release_recent" ON "release" ("project_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "release_by_version" ON "release" ("project_id","release_type_id","status","version_sort" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "release_superseded_by" ON "release" ("superseded_by");--> statement-breakpoint
CREATE INDEX "release_org_recent" ON "release" ("org_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "release_event_release" ON "release_event" ("release_id","id");--> statement-breakpoint
CREATE INDEX "run_release" ON "run" ("release_id","created_at" DESC NULLS LAST);--> statement-breakpoint
ALTER TABLE "release" ADD CONSTRAINT "release_superseded_by_release_id_fkey" FOREIGN KEY ("superseded_by") REFERENCES "release"("id");--> statement-breakpoint
ALTER TABLE "release_event" ADD CONSTRAINT "release_event_release_id_release_id_fkey" FOREIGN KEY ("release_id") REFERENCES "release"("id") ON DELETE CASCADE;