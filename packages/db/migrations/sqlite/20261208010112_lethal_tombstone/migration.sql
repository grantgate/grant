CREATE TABLE `run_event` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`org_id` text NOT NULL,
	`run_id` text NOT NULL,
	`type` text NOT NULL,
	`from_status` text,
	`to_status` text,
	`payload` text DEFAULT '{}' NOT NULL,
	`actor` text NOT NULL,
	`created_at` text NOT NULL,
	CONSTRAINT `fk_run_event_run_id_run_id_fk` FOREIGN KEY (`run_id`) REFERENCES `run`(`id`) ON DELETE CASCADE,
	CONSTRAINT "run_event_type_check" CHECK(type IN ('status_changed', 'dispatch_attempt', 'dispatch_result', 'provider_update', 'callback_event', 'approval', 'checklist_item', 'note', 'link', 'card_updated', 'late_update', 'error')),
	CONSTRAINT "run_event_payload_json" CHECK(json_valid(payload))
);
--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_run` (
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
	`external_ref` text,
	`executor_state` text,
	`dispatch_uncertain` integer DEFAULT false NOT NULL,
	`callback_token_hash` text,
	`callback_token_expires_at` text,
	`result` text,
	`started_at` text,
	`finished_at` text,
	`timeout_at` text,
	`next_reconcile_at` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`version` integer DEFAULT 1 NOT NULL,
	CONSTRAINT "run_status_check" CHECK(status IN ('created', 'awaiting_approval', 'blocked', 'rejected', 'expired', 'queued', 'cancelled', 'dispatch_failed', 'running', 'succeeded', 'failed', 'timed_out')),
	CONSTRAINT "run_source_check" CHECK(source IN ('web', 'chat', 'api', 'agent')),
	CONSTRAINT "run_env_exclusive_bool" CHECK(env_exclusive IN (0, 1)),
	CONSTRAINT "run_dispatch_uncertain_bool" CHECK(dispatch_uncertain IN (0, 1)),
	CONSTRAINT "run_external_ref_json" CHECK(external_ref IS NULL OR json_valid(external_ref)),
	CONSTRAINT "run_executor_state_json" CHECK(executor_state IS NULL OR json_valid(executor_state)),
	CONSTRAINT "run_result_json" CHECK(result IS NULL OR json_valid(result))
);
--> statement-breakpoint
INSERT INTO `__new_run`(`id`, `org_id`, `project_id`, `number`, `action_id`, `release_id`, `environment_id`, `status`, `lock_key`, `env_key`, `env_exclusive`, `op_token`, `actor_id`, `source`, `idempotency_key`, `created_at`, `updated_at`, `version`) SELECT `id`, `org_id`, `project_id`, `number`, `action_id`, `release_id`, `environment_id`, `status`, `lock_key`, `env_key`, `env_exclusive`, `op_token`, `actor_id`, `source`, `idempotency_key`, `created_at`, `updated_at`, `version` FROM `run`;--> statement-breakpoint
DROP TABLE `run`;--> statement-breakpoint
ALTER TABLE `__new_run` RENAME TO `run`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE UNIQUE INDEX `run_project_number` ON `run` (`project_id`,`number`);--> statement-breakpoint
CREATE UNIQUE INDEX `run_org_idempotency` ON `run` (`org_id`,`idempotency_key`);--> statement-breakpoint
CREATE UNIQUE INDEX `run_one_active_per_lock` ON `run` (`lock_key`) WHERE lock_key IS NOT NULL AND status IN ('created', 'awaiting_approval', 'blocked', 'queued', 'running');--> statement-breakpoint
CREATE INDEX `run_env_active` ON `run` (`env_key`) WHERE env_key IS NOT NULL AND status IN ('created', 'awaiting_approval', 'blocked', 'queued', 'running');--> statement-breakpoint
CREATE INDEX `run_project_recent` ON `run` (`project_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `run_reconcile` ON `run` (`next_reconcile_at`) WHERE status IN ('queued', 'running');--> statement-breakpoint
CREATE INDEX `run_event_run` ON `run_event` (`run_id`,`id`);