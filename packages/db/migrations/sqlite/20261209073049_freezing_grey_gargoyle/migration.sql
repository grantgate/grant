CREATE TABLE `instance_setting` (
	`key` text PRIMARY KEY,
	`value` text NOT NULL,
	`updated_at` text NOT NULL,
	CONSTRAINT "instance_setting_value_json" CHECK(json_valid(value))
);
--> statement-breakpoint
ALTER TABLE `auth_user` ADD `is_instance_admin` integer DEFAULT false NOT NULL;