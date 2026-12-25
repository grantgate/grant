CREATE TABLE "change" (
	"id" uuid PRIMARY KEY,
	"org_id" uuid NOT NULL,
	"release_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"sha" text NOT NULL,
	"author_name" text,
	"author_login" text,
	"message" text NOT NULL,
	"pr_number" integer,
	"pr_url" text,
	"issue_keys" jsonb DEFAULT '[]' NOT NULL,
	"committed_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "card_message" ADD COLUMN "run_id" uuid;--> statement-breakpoint
ALTER TABLE "card_message" ADD COLUMN "render_hash" text;--> statement-breakpoint
ALTER TABLE "card_message" ADD COLUMN "refused_hash" text;--> statement-breakpoint
ALTER TABLE "release" ADD COLUMN "build_url" text;--> statement-breakpoint
ALTER TABLE "run" ADD COLUMN "card_version" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
-- Added by hand, as drizzle-kit writes no data statement: the runs that are there now count as shown.
-- Nothing writes card_version yet, so whatever turns the card scan on must deal with runs changed since.
UPDATE run SET card_version = version;--> statement-breakpoint
ALTER TABLE "run" ADD COLUMN "release_snapshot" jsonb;--> statement-breakpoint
ALTER TABLE "auth_session" ADD COLUMN "passkey_at" timestamp with time zone;--> statement-breakpoint
CREATE UNIQUE INDEX "change_release_position" ON "change" ("release_id","position");--> statement-breakpoint
CREATE INDEX "run_card_due" ON "run" ("id") WHERE card_version < version;--> statement-breakpoint
ALTER TABLE "change" ADD CONSTRAINT "change_release_id_release_id_fkey" FOREIGN KEY ("release_id") REFERENCES "release"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "release_event" DROP CONSTRAINT "release_event_type_check", ADD CONSTRAINT "release_event_type_check" CHECK (type IN ('announced', 'reannounced', 'enriched', 'failed', 'superseded', 'restored', 'withdrawn', 'fields_updated', 'external_result'));