CREATE TABLE `job` (
	`id` text PRIMARY KEY,
	`org_id` text,
	`type` text NOT NULL,
	`payload` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`priority` integer DEFAULT 0 NOT NULL,
	`run_at` text NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`max_attempts` integer DEFAULT 5 NOT NULL,
	`locked_by` text,
	`locked_until` text,
	`last_error` text,
	`dedupe_key` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`finished_at` text,
	CONSTRAINT "job_status_check" CHECK(status IN ('pending', 'running', 'succeeded', 'dead')),
	CONSTRAINT "job_payload_json" CHECK(json_valid(payload)),
	CONSTRAINT "job_last_error_json" CHECK(last_error IS NULL OR json_valid(last_error))
);
--> statement-breakpoint
CREATE TABLE `run` (
	`id` text PRIMARY KEY,
	`org_id` text NOT NULL,
	`project_id` text NOT NULL,
	`number` integer NOT NULL,
	`action_id` text NOT NULL,
	`release_id` text NOT NULL,
	`environment_id` text,
	`status` text NOT NULL,
	`lock_key` text,
	`env_key` text,
	`env_exclusive` integer DEFAULT false NOT NULL,
	`op_token` text,
	`actor_id` text NOT NULL,
	`source` text NOT NULL,
	`idempotency_key` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`version` integer DEFAULT 1 NOT NULL,
	CONSTRAINT "run_status_check" CHECK(status IN ('created', 'awaiting_approval', 'blocked', 'rejected', 'expired', 'queued', 'cancelled', 'dispatch_failed', 'running', 'succeeded', 'failed', 'timed_out')),
	CONSTRAINT "run_source_check" CHECK(source IN ('web', 'chat', 'api', 'agent'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `job_dedupe_open` ON `job` (`dedupe_key`) WHERE dedupe_key IS NOT NULL AND status IN ('pending', 'running');--> statement-breakpoint
CREATE INDEX `job_ready` ON `job` (`priority`,`run_at`) WHERE status = 'pending';--> statement-breakpoint
CREATE UNIQUE INDEX `run_project_number` ON `run` (`project_id`,`number`);--> statement-breakpoint
CREATE UNIQUE INDEX `run_org_idempotency` ON `run` (`org_id`,`idempotency_key`);--> statement-breakpoint
CREATE UNIQUE INDEX `run_one_active_per_lock` ON `run` (`lock_key`) WHERE lock_key IS NOT NULL AND status IN ('created', 'awaiting_approval', 'blocked', 'queued', 'running');--> statement-breakpoint
CREATE INDEX `run_env_active` ON `run` (`env_key`) WHERE env_key IS NOT NULL AND status IN ('created', 'awaiting_approval', 'blocked', 'queued', 'running');--> statement-breakpoint
CREATE INDEX `run_project_recent` ON `run` (`project_id`,`created_at`);