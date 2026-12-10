PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_config_revision` (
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
	`editors` text DEFAULT '[]' NOT NULL,
	`rejection` text,
	`published_by` text,
	`published_at` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	CONSTRAINT `fk_config_revision_project_id_project_id_fk` FOREIGN KEY (`project_id`) REFERENCES `project`(`id`) ON DELETE CASCADE,
	CONSTRAINT "config_revision_status_check" CHECK(status IN ('draft', 'pending_approval', 'published', 'superseded', 'discarded')),
	CONSTRAINT "config_revision_document_json" CHECK(json_valid(document)),
	CONSTRAINT "config_revision_summary_json" CHECK(change_summary IS NULL OR json_valid(change_summary)),
	CONSTRAINT "config_revision_editors_json" CHECK(json_valid(editors) AND json_type(editors) = 'array'),
	CONSTRAINT "config_revision_rejection_json" CHECK(rejection IS NULL OR json_valid(rejection))
);
--> statement-breakpoint
INSERT INTO `__new_config_revision`(`id`, `org_id`, `project_id`, `number`, `status`, `schema_version`, `document`, `document_hash`, `base_revision_id`, `draft_version`, `change_summary`, `requires_approval`, `op_token`, `author_id`, `editors`, `published_by`, `published_at`, `created_at`, `updated_at`) SELECT `id`, `org_id`, `project_id`, `number`, `status`, `schema_version`, `document`, `document_hash`, `base_revision_id`, `draft_version`, `change_summary`, `requires_approval`, `op_token`, `author_id`, CASE WHEN `author_id` IS NULL THEN '[]' ELSE json_array(`author_id`) END, `published_by`, `published_at`, `created_at`, `updated_at` FROM `config_revision`;--> statement-breakpoint
DROP TABLE `config_revision`;--> statement-breakpoint
ALTER TABLE `__new_config_revision` RENAME TO `config_revision`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE UNIQUE INDEX `config_revision_number` ON `config_revision` (`project_id`,`number`);--> statement-breakpoint
CREATE UNIQUE INDEX `config_revision_one_open` ON `config_revision` (`project_id`) WHERE status IN ('draft', 'pending_approval');--> statement-breakpoint
CREATE INDEX `config_revision_history` ON `config_revision` (`project_id`,`number`) WHERE number IS NOT NULL;