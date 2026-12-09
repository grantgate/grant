CREATE TABLE `release` (
	`id` text PRIMARY KEY,
	`org_id` text NOT NULL,
	`project_id` text NOT NULL,
	`release_type_id` text NOT NULL,
	`tag` text NOT NULL,
	`version` text NOT NULL,
	`version_sort` text NOT NULL,
	`commit_sha` text,
	`ref` text,
	`url` text,
	`status` text NOT NULL,
	`source` text NOT NULL,
	`fields` text DEFAULT '{}' NOT NULL,
	`revision` integer DEFAULT 1 NOT NULL,
	`config_revision_id` text NOT NULL,
	`changes_count` integer DEFAULT 0 NOT NULL,
	`authors` text DEFAULT '[]' NOT NULL,
	`announced_by` text NOT NULL,
	`superseded_by` text,
	`op_token` text,
	`row_version` integer DEFAULT 1 NOT NULL,
	`build_pending` integer DEFAULT false NOT NULL,
	`build_attempt` integer,
	`enriched_at` text,
	`ready_at` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	CONSTRAINT `fk_release_superseded_by_release_id_fk` FOREIGN KEY (`superseded_by`) REFERENCES `release`(`id`),
	CONSTRAINT "release_status_check" CHECK(status IN ('building', 'ready', 'failed', 'superseded', 'withdrawn')),
	CONSTRAINT "release_source_check" CHECK(source IN ('api', 'scm_tag', 'scm_release', 'ci_run', 'manual')),
	CONSTRAINT "release_version_json" CHECK(json_valid(version)),
	CONSTRAINT "release_fields_json" CHECK(json_valid(fields)),
	CONSTRAINT "release_authors_json" CHECK(json_valid(authors)),
	CONSTRAINT "release_build_pending_bool" CHECK(build_pending IN (0, 1)),
	CONSTRAINT "release_build_attempt_positive" CHECK(build_attempt IS NULL OR build_attempt >= 1)
);
--> statement-breakpoint
CREATE TABLE `release_event` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`org_id` text NOT NULL,
	`release_id` text NOT NULL,
	`type` text NOT NULL,
	`payload` text DEFAULT '{}' NOT NULL,
	`actor` text NOT NULL,
	`created_at` text NOT NULL,
	CONSTRAINT `fk_release_event_release_id_release_id_fk` FOREIGN KEY (`release_id`) REFERENCES `release`(`id`) ON DELETE CASCADE,
	CONSTRAINT "release_event_type_check" CHECK(type IN ('announced', 'reannounced', 'enriched', 'failed', 'superseded', 'restored', 'withdrawn', 'fields_updated')),
	CONSTRAINT "release_event_payload_json" CHECK(json_valid(payload))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `release_project_type_tag` ON `release` (`project_id`,`release_type_id`,`tag`);--> statement-breakpoint
CREATE INDEX `release_recent` ON `release` (`project_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `release_by_version` ON `release` (`project_id`,`release_type_id`,`status`,`version_sort`);--> statement-breakpoint
CREATE INDEX `release_superseded_by` ON `release` (`superseded_by`);--> statement-breakpoint
CREATE INDEX `release_org_recent` ON `release` (`org_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `release_event_release` ON `release_event` (`release_id`,`id`);--> statement-breakpoint
CREATE INDEX `run_release` ON `run` (`release_id`,`created_at`);