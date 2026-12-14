ALTER TABLE `run` ADD `request_hash` text;--> statement-breakpoint
ALTER TABLE `run` ADD `config_revision_id` text;--> statement-breakpoint
ALTER TABLE `run` ADD `release_revision` integer;--> statement-breakpoint
ALTER TABLE `run` ADD `inputs` text;--> statement-breakpoint
ALTER TABLE `run` ADD `reason` text;--> statement-breakpoint
ALTER TABLE `run` ADD `approvals_required` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `run` ADD `expires_at` text;--> statement-breakpoint
ALTER TABLE `run` ADD `queued_at` text;--> statement-breakpoint
ALTER TABLE `run` ADD `dispatch_at` text;--> statement-breakpoint
CREATE INDEX `run_release_action_number` ON `run` (`release_id`,`action_id`,`environment_id`,`release_revision`,`number`);