CREATE TABLE "card_message" (
	"id" uuid PRIMARY KEY,
	"org_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"channel_id" text NOT NULL,
	"connection_id" uuid NOT NULL,
	"card_key" text NOT NULL,
	"update_mode" text NOT NULL,
	"release_id" uuid,
	"thread_key" text,
	"target" text,
	"channel_mode" text,
	"platform_ref" jsonb,
	"last_event" text,
	"seq" integer DEFAULT 0 NOT NULL,
	"release_version" integer,
	"release_revision" integer,
	"config_revision_id" uuid,
	"lease_by" text,
	"lease_event" text,
	"lapsed_event" text,
	"lease_until" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "card_message_update_mode_check" CHECK (update_mode IN ('in_place', 'thread', 'new')),
	CONSTRAINT "card_message_channel_mode_check" CHECK (channel_mode IS NULL OR channel_mode IN ('app', 'webhook'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "card_message_key" ON "card_message" ("project_id","channel_id","card_key");--> statement-breakpoint
CREATE INDEX "card_message_release" ON "card_message" ("release_id");