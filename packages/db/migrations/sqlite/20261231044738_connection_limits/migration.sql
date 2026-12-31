ALTER TABLE `connection` ADD `project_ids` text;--> statement-breakpoint
ALTER TABLE `connection` ADD `protected_only` integer DEFAULT 0 NOT NULL;