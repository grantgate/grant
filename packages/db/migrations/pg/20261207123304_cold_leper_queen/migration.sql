CREATE TABLE "job" (
	"id" uuid PRIMARY KEY,
	"org_id" uuid,
	"type" text NOT NULL,
	"payload" jsonb NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"priority" smallint DEFAULT 0 NOT NULL,
	"run_at" timestamp with time zone NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"max_attempts" integer DEFAULT 5 NOT NULL,
	"locked_by" text,
	"locked_until" timestamp with time zone,
	"last_error" jsonb,
	"dedupe_key" text,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "job_status_check" CHECK (status IN ('pending', 'running', 'succeeded', 'dead'))
);
--> statement-breakpoint
CREATE TABLE "run" (
	"id" uuid PRIMARY KEY,
	"org_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"number" integer NOT NULL,
	"action_id" text NOT NULL,
	"release_id" uuid NOT NULL,
	"environment_id" text,
	"status" text NOT NULL,
	"lock_key" text,
	"env_key" text,
	"env_exclusive" boolean DEFAULT false NOT NULL,
	"op_token" text,
	"actor_id" text NOT NULL,
	"source" text NOT NULL,
	"idempotency_key" text,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "run_status_check" CHECK (status IN ('created', 'awaiting_approval', 'blocked', 'rejected', 'expired', 'queued', 'cancelled', 'dispatch_failed', 'running', 'succeeded', 'failed', 'timed_out')),
	CONSTRAINT "run_source_check" CHECK (source IN ('web', 'chat', 'api', 'agent'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "job_dedupe_open" ON "job" ("dedupe_key") WHERE dedupe_key IS NOT NULL AND status IN ('pending', 'running');--> statement-breakpoint
CREATE INDEX "job_ready" ON "job" ("priority" DESC NULLS LAST,"run_at") WHERE status = 'pending';--> statement-breakpoint
CREATE UNIQUE INDEX "run_project_number" ON "run" ("project_id","number");--> statement-breakpoint
CREATE UNIQUE INDEX "run_org_idempotency" ON "run" ("org_id","idempotency_key");--> statement-breakpoint
CREATE UNIQUE INDEX "run_one_active_per_lock" ON "run" ("lock_key") WHERE lock_key IS NOT NULL AND status IN ('created', 'awaiting_approval', 'blocked', 'queued', 'running');--> statement-breakpoint
CREATE INDEX "run_env_active" ON "run" ("env_key") WHERE env_key IS NOT NULL AND status IN ('created', 'awaiting_approval', 'blocked', 'queued', 'running');--> statement-breakpoint
CREATE INDEX "run_project_recent" ON "run" ("project_id","created_at" DESC NULLS LAST);