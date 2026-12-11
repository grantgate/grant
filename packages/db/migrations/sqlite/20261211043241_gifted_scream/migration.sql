CREATE TABLE `connection` (
	`id` text PRIMARY KEY,
	`org_id` text NOT NULL,
	`kind` text NOT NULL,
	`name` text NOT NULL,
	`config` text DEFAULT '{}' NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`status_detail` text,
	`connector_version` text NOT NULL,
	`last_checked_at` text,
	`created_by` text,
	`row_version` integer DEFAULT 1 NOT NULL,
	`op_token` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	CONSTRAINT "connection_status_check" CHECK(status IN ('pending', 'ok', 'degraded', 'error', 'disabled')),
	CONSTRAINT "connection_config_json" CHECK(json_valid(config))
);
--> statement-breakpoint
CREATE TABLE `secret` (
	`id` text PRIMARY KEY,
	`org_id` text NOT NULL,
	`scope` text NOT NULL,
	`name` text NOT NULL,
	`ciphertext` text NOT NULL,
	`wrapped_dek` text NOT NULL,
	`kek_id` text NOT NULL,
	`version` integer DEFAULT 1 NOT NULL,
	`fingerprint` text NOT NULL,
	`created_by` text,
	`created_at` text NOT NULL,
	`updated_by` text,
	`updated_at` text NOT NULL,
	CONSTRAINT "secret_version_check" CHECK(version >= 1),
	CONSTRAINT "secret_name_check" CHECK(length(name) BETWEEN 1 AND 64 AND name GLOB '[A-Z]*' AND name NOT GLOB '*[^A-Z0-9_]*')
);
--> statement-breakpoint
CREATE UNIQUE INDEX `connection_org_name` ON `connection` (`org_id`,`name`);--> statement-breakpoint
CREATE INDEX `connection_org_kind` ON `connection` (`org_id`,`kind`);--> statement-breakpoint
CREATE UNIQUE INDEX `secret_org_scope_name` ON `secret` (`org_id`,`scope`,`name`);--> statement-breakpoint
CREATE INDEX `secret_kek` ON `secret` (`kek_id`);--> statement-breakpoint
-- Written by hand: usages recorded before connections existed name none (a remote list's connection was
-- not checked). They are projections of published configuration, rewritten at its next publish, which now
-- reports such a connection (CFG-200).
DELETE FROM `project_connection_usage`;--> statement-breakpoint
-- Written by hand (drizzle-kit has no triggers): a usage names a connection of its own organization, as the
-- foreign key on Postgres does. SQLite writes one at a time, so a publish whose connection was deleted after
-- its check fails here instead of recording a usage of nothing (.plan/10 D-10.31).
CREATE TRIGGER `project_connection_usage_connection` BEFORE INSERT ON `project_connection_usage`
FOR EACH ROW WHEN NOT EXISTS (
    SELECT 1 FROM `connection` WHERE `id` = NEW.`connection_id` AND `org_id` = NEW.`org_id`
)
BEGIN
    SELECT RAISE(ABORT, 'connection_missing: project_connection_usage names no connection of its organization');
END;
