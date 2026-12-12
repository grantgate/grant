CREATE TABLE `card_message` (
	`id` text PRIMARY KEY,
	`org_id` text NOT NULL,
	`project_id` text NOT NULL,
	`channel_id` text NOT NULL,
	`connection_id` text NOT NULL,
	`card_key` text NOT NULL,
	`update_mode` text NOT NULL,
	`release_id` text,
	`thread_key` text,
	`target` text,
	`channel_mode` text,
	`platform_ref` text,
	`last_event` text,
	`seq` integer DEFAULT 0 NOT NULL,
	`release_version` integer,
	`release_revision` integer,
	`config_revision_id` text,
	`lease_by` text,
	`lease_event` text,
	`lapsed_event` text,
	`lease_until` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	CONSTRAINT "card_message_update_mode_check" CHECK(update_mode IN ('in_place', 'thread', 'new')),
	CONSTRAINT "card_message_channel_mode_check" CHECK(channel_mode IS NULL OR channel_mode IN ('app', 'webhook')),
	CONSTRAINT "card_message_platform_ref_json" CHECK(platform_ref IS NULL OR json_valid(platform_ref))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `card_message_key` ON `card_message` (`project_id`,`channel_id`,`card_key`);--> statement-breakpoint
CREATE INDEX `card_message_release` ON `card_message` (`release_id`);