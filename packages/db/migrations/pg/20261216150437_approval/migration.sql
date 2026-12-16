CREATE TABLE "approval" (
	"id" uuid PRIMARY KEY,
	"org_id" uuid NOT NULL,
	"subject_type" text NOT NULL,
	"subject_id" uuid NOT NULL,
	"kind" text DEFAULT 'standard' NOT NULL,
	"decision" text NOT NULL,
	"approver_id" uuid NOT NULL,
	"comment" text,
	"source" text NOT NULL,
	"step_up_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "approval_created_at_check" CHECK (created_at >= TIMESTAMPTZ '0001-01-01 00:00:00+00' AND created_at < TIMESTAMPTZ '10000-01-01 00:00:00+00'),
	CONSTRAINT "approval_step_up_at_check" CHECK (step_up_at >= TIMESTAMPTZ '0001-01-01 00:00:00+00' AND step_up_at < TIMESTAMPTZ '10000-01-01 00:00:00+00'),
	CONSTRAINT "approval_subject_type_check" CHECK (subject_type = 'run'),
	CONSTRAINT "approval_kind_check" CHECK (kind IN ('standard', 'break_glass')),
	CONSTRAINT "approval_decision_check" CHECK (decision IN ('approved', 'rejected')),
	CONSTRAINT "approval_source_check" CHECK (source IN ('web', 'chat', 'api'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "approval_one_decision" ON "approval" ("subject_type","subject_id","kind","approver_id");--> statement-breakpoint
CREATE INDEX "approval_org" ON "approval" ("org_id");--> statement-breakpoint
CREATE INDEX "approval_approver" ON "approval" ("approver_id");--> statement-breakpoint
ALTER TABLE "approval" ADD CONSTRAINT "approval_org_id_auth_organization_id_fkey" FOREIGN KEY ("org_id") REFERENCES "auth_organization"("id") ON DELETE CASCADE;