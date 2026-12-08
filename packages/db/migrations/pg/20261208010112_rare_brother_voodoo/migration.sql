CREATE TABLE "run_event" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "run_event_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"org_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"type" text NOT NULL,
	"from_status" text,
	"to_status" text,
	"payload" jsonb DEFAULT '{}' NOT NULL,
	"actor" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "run_event_type_check" CHECK (type IN ('status_changed', 'dispatch_attempt', 'dispatch_result', 'provider_update', 'callback_event', 'approval', 'checklist_item', 'note', 'link', 'card_updated', 'late_update', 'error'))
);
--> statement-breakpoint
ALTER TABLE "run" ADD COLUMN "external_ref" jsonb;--> statement-breakpoint
ALTER TABLE "run" ADD COLUMN "executor_state" jsonb;--> statement-breakpoint
ALTER TABLE "run" ADD COLUMN "dispatch_uncertain" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "run" ADD COLUMN "callback_token_hash" text;--> statement-breakpoint
ALTER TABLE "run" ADD COLUMN "callback_token_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "run" ADD COLUMN "result" jsonb;--> statement-breakpoint
ALTER TABLE "run" ADD COLUMN "started_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "run" ADD COLUMN "finished_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "run" ADD COLUMN "timeout_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "run" ADD COLUMN "next_reconcile_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "run_reconcile" ON "run" ("next_reconcile_at") WHERE status IN ('queued', 'running');--> statement-breakpoint
CREATE INDEX "run_event_run" ON "run_event" ("run_id","id");--> statement-breakpoint
ALTER TABLE "run_event" ADD CONSTRAINT "run_event_run_id_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "run"("id") ON DELETE CASCADE;