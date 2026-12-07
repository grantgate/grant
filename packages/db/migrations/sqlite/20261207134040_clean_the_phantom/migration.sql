CREATE TABLE `config_revision` (
	`id` text PRIMARY KEY,
	`org_id` text NOT NULL,
	`project_id` text NOT NULL,
	`number` integer,
	`status` text NOT NULL,
	`schema_version` integer NOT NULL,
	`document` text NOT NULL,
	`document_hash` text,
	`base_revision_id` text,
	`draft_version` integer DEFAULT 1 NOT NULL,
	`change_summary` text,
	`requires_approval` integer DEFAULT false NOT NULL,
	`op_token` text,
	`author_id` text,
	`published_by` text,
	`published_at` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	CONSTRAINT `fk_config_revision_project_id_project_id_fk` FOREIGN KEY (`project_id`) REFERENCES `project`(`id`) ON DELETE CASCADE,
	CONSTRAINT "config_revision_status_check" CHECK(status IN ('draft', 'pending_approval', 'published', 'superseded', 'discarded')),
	CONSTRAINT "config_revision_document_json" CHECK(json_valid(document)),
	CONSTRAINT "config_revision_summary_json" CHECK(change_summary IS NULL OR json_valid(change_summary))
);
--> statement-breakpoint
CREATE TABLE `project` (
	`id` text PRIMARY KEY,
	`org_id` text NOT NULL,
	`slug` text NOT NULL,
	`name` text NOT NULL,
	`icon` text,
	`color` text,
	`description` text,
	`published_revision_id` text,
	`revision_seq` integer DEFAULT 0 NOT NULL,
	`archived_at` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `project_action` (
	`project_id` text NOT NULL,
	`org_id` text NOT NULL,
	`revision_id` text NOT NULL,
	`action_id` text NOT NULL,
	`label` text NOT NULL,
	`style` text NOT NULL,
	`order_index` integer NOT NULL,
	`executor_kind` text NOT NULL,
	`connection_id` text,
	`environment_ids` text NOT NULL,
	`release_type_ids` text NOT NULL,
	`lock_scope` text NOT NULL,
	`lock_group` text NOT NULL,
	CONSTRAINT `project_action_pk` PRIMARY KEY(`project_id`, `action_id`),
	CONSTRAINT `fk_project_action_project_id_project_id_fk` FOREIGN KEY (`project_id`) REFERENCES `project`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `project_channel` (
	`project_id` text NOT NULL,
	`org_id` text NOT NULL,
	`revision_id` text NOT NULL,
	`channel_id` text NOT NULL,
	`kind` text NOT NULL,
	`connection_id` text,
	`target` text NOT NULL,
	`mode` text NOT NULL,
	CONSTRAINT `project_channel_pk` PRIMARY KEY(`project_id`, `channel_id`),
	CONSTRAINT `fk_project_channel_project_id_project_id_fk` FOREIGN KEY (`project_id`) REFERENCES `project`(`id`) ON DELETE CASCADE,
	CONSTRAINT "project_channel_mode_check" CHECK(mode IN ('app', 'webhook'))
);
--> statement-breakpoint
CREATE TABLE `project_connection_usage` (
	`project_id` text NOT NULL,
	`org_id` text NOT NULL,
	`revision_id` text NOT NULL,
	`connection_id` text NOT NULL,
	`path` text NOT NULL,
	CONSTRAINT `project_connection_usage_pk` PRIMARY KEY(`project_id`, `path`),
	CONSTRAINT `fk_project_connection_usage_project_id_project_id_fk` FOREIGN KEY (`project_id`) REFERENCES `project`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `project_environment` (
	`project_id` text NOT NULL,
	`org_id` text NOT NULL,
	`revision_id` text NOT NULL,
	`environment_id` text NOT NULL,
	`name` text NOT NULL,
	`order_index` integer NOT NULL,
	`color` text,
	`protected` integer NOT NULL,
	CONSTRAINT `project_environment_pk` PRIMARY KEY(`project_id`, `environment_id`),
	CONSTRAINT `fk_project_environment_project_id_project_id_fk` FOREIGN KEY (`project_id`) REFERENCES `project`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `project_release_type` (
	`project_id` text NOT NULL,
	`org_id` text NOT NULL,
	`revision_id` text NOT NULL,
	`release_type_id` text NOT NULL,
	`name` text NOT NULL,
	`source_kinds` text NOT NULL,
	`tag_pattern` text NOT NULL,
	`tag_syntax` text NOT NULL,
	`version_scheme` text NOT NULL,
	CONSTRAINT `project_release_type_pk` PRIMARY KEY(`project_id`, `release_type_id`),
	CONSTRAINT `fk_project_release_type_project_id_project_id_fk` FOREIGN KEY (`project_id`) REFERENCES `project`(`id`) ON DELETE CASCADE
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
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`version` integer DEFAULT 1 NOT NULL,
	CONSTRAINT "run_status_check" CHECK(status IN ('created', 'awaiting_approval', 'blocked', 'rejected', 'expired', 'queued', 'cancelled', 'dispatch_failed', 'running', 'succeeded', 'failed', 'timed_out')),
	CONSTRAINT "run_source_check" CHECK(source IN ('web', 'chat', 'api', 'agent')),
	CONSTRAINT "run_env_exclusive_bool" CHECK(env_exclusive IN (0, 1))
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
CREATE UNIQUE INDEX `config_revision_number` ON `config_revision` (`project_id`,`number`);--> statement-breakpoint
CREATE UNIQUE INDEX `config_revision_one_open` ON `config_revision` (`project_id`) WHERE status IN ('draft', 'pending_approval');--> statement-breakpoint
CREATE INDEX `config_revision_history` ON `config_revision` (`project_id`,`number`) WHERE number IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `project_org_slug` ON `project` (`org_id`,`slug`);--> statement-breakpoint
CREATE INDEX `project_action_connection` ON `project_action` (`connection_id`);--> statement-breakpoint
CREATE INDEX `project_channel_connection` ON `project_channel` (`connection_id`);--> statement-breakpoint
CREATE INDEX `project_connection_usage_connection` ON `project_connection_usage` (`connection_id`);