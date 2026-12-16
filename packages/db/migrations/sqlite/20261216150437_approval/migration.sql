CREATE TABLE `approval` (
	`id` text PRIMARY KEY,
	`org_id` text NOT NULL,
	`subject_type` text NOT NULL,
	`subject_id` text NOT NULL,
	`kind` text DEFAULT 'standard' NOT NULL,
	`decision` text NOT NULL,
	`approver_id` text NOT NULL,
	`comment` text,
	`source` text NOT NULL,
	`step_up_at` text,
	`created_at` text NOT NULL,
	CONSTRAINT `fk_approval_org_id_auth_organization_id_fk` FOREIGN KEY (`org_id`) REFERENCES `auth_organization`(`id`) ON DELETE CASCADE,
	CONSTRAINT "approval_id_uuid" CHECK(typeof("id") = 'text' AND length("id") = 36 AND instr("id", char(0)) = 0
        AND "id" GLOB '????????-????-????-????-????????????'
        AND length(replace("id", '-', '')) = 32 AND "id" NOT GLOB '*[^0-9a-f-]*'),
	CONSTRAINT "approval_subject_id_uuid" CHECK(typeof("subject_id") = 'text' AND length("subject_id") = 36 AND instr("subject_id", char(0)) = 0
        AND "subject_id" GLOB '????????-????-????-????-????????????'
        AND length(replace("subject_id", '-', '')) = 32 AND "subject_id" NOT GLOB '*[^0-9a-f-]*'),
	CONSTRAINT "approval_approver_id_uuid" CHECK(typeof("approver_id") = 'text' AND length("approver_id") = 36 AND instr("approver_id", char(0)) = 0
        AND "approver_id" GLOB '????????-????-????-????-????????????'
        AND length(replace("approver_id", '-', '')) = 32 AND "approver_id" NOT GLOB '*[^0-9a-f-]*'),
	CONSTRAINT "approval_subject_type_check" CHECK(subject_type = 'run'),
	CONSTRAINT "approval_kind_check" CHECK(kind IN ('standard', 'break_glass')),
	CONSTRAINT "approval_decision_check" CHECK(decision IN ('approved', 'rejected')),
	CONSTRAINT "approval_source_check" CHECK(source IN ('web', 'chat', 'api')),
	CONSTRAINT "approval_created_at_check" CHECK(coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', "created_at", '+0 seconds') = "created_at"
        AND "created_at" >= '0001-01-01T00:00:00.000Z', 0)),
	CONSTRAINT "approval_step_up_at_check" CHECK(step_up_at IS NULL OR coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', "step_up_at", '+0 seconds') = "step_up_at"
        AND "step_up_at" >= '0001-01-01T00:00:00.000Z', 0))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `approval_one_decision` ON `approval` (`subject_type`,`subject_id`,`kind`,`approver_id`);--> statement-breakpoint
CREATE INDEX `approval_org` ON `approval` (`org_id`);--> statement-breakpoint
CREATE INDEX `approval_approver` ON `approval` (`approver_id`);