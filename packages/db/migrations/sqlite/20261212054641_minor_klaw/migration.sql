CREATE TABLE `role_binding` (
	`id` text PRIMARY KEY,
	`org_id` text NOT NULL,
	`project_id` text NOT NULL,
	`subject_type` text DEFAULT 'user' NOT NULL,
	`subject_id` text NOT NULL,
	`role` text NOT NULL,
	`expires_at` text,
	`created_by` text,
	`created_at` text NOT NULL,
	CONSTRAINT "role_binding_subject_check" CHECK(subject_type IN ('user', 'team')),
	CONSTRAINT "role_binding_role_check" CHECK(role IN ('project_admin', 'builder', 'deployer', 'approver', 'viewer'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `role_binding_key` ON `role_binding` (`project_id`,`subject_type`,`subject_id`,`role`);--> statement-breakpoint
CREATE INDEX `role_binding_subject` ON `role_binding` (`org_id`,`subject_type`,`subject_id`);