CREATE TABLE "connection" (
	"id" uuid PRIMARY KEY,
	"org_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"config" jsonb DEFAULT '{}' NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"status_detail" text,
	"connector_version" text NOT NULL,
	"last_checked_at" timestamp with time zone,
	"created_by" uuid,
	"row_version" integer DEFAULT 1 NOT NULL,
	"op_token" text,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "connection_status_check" CHECK (status IN ('pending', 'ok', 'degraded', 'error', 'disabled'))
);
--> statement-breakpoint
CREATE TABLE "secret" (
	"id" uuid PRIMARY KEY,
	"org_id" uuid NOT NULL,
	"scope" text NOT NULL,
	"name" text NOT NULL,
	"ciphertext" text NOT NULL,
	"wrapped_dek" text NOT NULL,
	"kek_id" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"fingerprint" text NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone NOT NULL,
	"updated_by" uuid,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "secret_version_check" CHECK (version >= 1),
	CONSTRAINT "secret_name_check" CHECK (name ~ '^[A-Z][A-Z0-9_]{0,63}$')
);
--> statement-breakpoint
CREATE UNIQUE INDEX "connection_org_name" ON "connection" ("org_id","name");--> statement-breakpoint
CREATE UNIQUE INDEX "connection_org_id" ON "connection" ("org_id","id");--> statement-breakpoint
CREATE INDEX "connection_org_kind" ON "connection" ("org_id","kind");--> statement-breakpoint
CREATE UNIQUE INDEX "secret_org_scope_name" ON "secret" ("org_id","scope","name");--> statement-breakpoint
CREATE INDEX "secret_kek" ON "secret" ("kek_id");--> statement-breakpoint
-- Written by hand: usages recorded before connections existed name none (a remote list's connection was
-- not checked), so the constraint could not be added over them. They are projections of published
-- configuration, rewritten at its next publish, which now reports such a connection (CFG-200).
DELETE FROM "project_connection_usage";--> statement-breakpoint
ALTER TABLE "project_connection_usage" ADD CONSTRAINT "project_connection_usage_connection_fkey" FOREIGN KEY ("org_id","connection_id") REFERENCES "connection"("org_id","id");