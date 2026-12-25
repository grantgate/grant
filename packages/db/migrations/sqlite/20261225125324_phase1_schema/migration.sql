CREATE TABLE `change` (
	`id` text PRIMARY KEY,
	`org_id` text NOT NULL,
	`release_id` text NOT NULL,
	`position` integer NOT NULL,
	`sha` text NOT NULL,
	`author_name` text,
	`author_login` text,
	`message` text NOT NULL,
	`pr_number` integer,
	`pr_url` text,
	`issue_keys` text DEFAULT '[]' NOT NULL,
	`committed_at` text,
	CONSTRAINT `fk_change_release_id_release_id_fk` FOREIGN KEY (`release_id`) REFERENCES `release`(`id`) ON DELETE CASCADE,
	CONSTRAINT "change_issue_keys_json" CHECK(json_valid(issue_keys))
);
--> statement-breakpoint
ALTER TABLE `card_message` ADD `run_id` text;--> statement-breakpoint
ALTER TABLE `card_message` ADD `render_hash` text;--> statement-breakpoint
ALTER TABLE `card_message` ADD `refused_hash` text;--> statement-breakpoint
ALTER TABLE `release` ADD `build_url` text;--> statement-breakpoint
ALTER TABLE `run` ADD `card_version` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
-- Added by hand, as drizzle-kit writes no data statement: the runs that are there now count as shown.
-- Nothing writes card_version yet, so whatever turns the card scan on must deal with runs changed since.
UPDATE run SET card_version = version;--> statement-breakpoint
ALTER TABLE `run` ADD `release_snapshot` text;--> statement-breakpoint
ALTER TABLE `auth_session` ADD `passkey_at` text;--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_release_event` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`org_id` text NOT NULL,
	`release_id` text NOT NULL,
	`type` text NOT NULL,
	`payload` text DEFAULT '{}' NOT NULL,
	`actor` text NOT NULL,
	`created_at` text NOT NULL,
	CONSTRAINT `fk_release_event_release_id_release_id_fk` FOREIGN KEY (`release_id`) REFERENCES `release`(`id`) ON DELETE CASCADE,
	CONSTRAINT "release_event_type_check" CHECK(type IN ('announced', 'reannounced', 'enriched', 'failed', 'superseded', 'restored', 'withdrawn', 'fields_updated', 'external_result')),
	CONSTRAINT "release_event_payload_json" CHECK(json_valid(payload))
);
--> statement-breakpoint
INSERT INTO `__new_release_event`(`id`, `org_id`, `release_id`, `type`, `payload`, `actor`, `created_at`) SELECT `id`, `org_id`, `release_id`, `type`, `payload`, `actor`, `created_at` FROM `release_event`;--> statement-breakpoint
DROP TABLE `release_event`;--> statement-breakpoint
ALTER TABLE `__new_release_event` RENAME TO `release_event`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `release_event_release` ON `release_event` (`release_id`,`id`);--> statement-breakpoint
CREATE UNIQUE INDEX `change_release_position` ON `change` (`release_id`,`position`);--> statement-breakpoint
CREATE INDEX `run_card_due` ON `run` (`id`) WHERE card_version < version;