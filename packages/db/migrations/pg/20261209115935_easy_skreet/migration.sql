CREATE TABLE "api_token" (
	"id" uuid PRIMARY KEY,
	"org_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"project_id" uuid,
	"user_id" uuid,
	"name" text NOT NULL,
	"prefix" text NOT NULL,
	"last4" text NOT NULL,
	"token_hash" text NOT NULL,
	"scopes" jsonb NOT NULL,
	"source" text DEFAULT 'manual' NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"last_used_at" timestamp with time zone,
	"last_used_ip" text,
	"revoked_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "api_token_kind_check" CHECK (kind IN ('pat', 'ci')),
	CONSTRAINT "api_token_source_check" CHECK (source IN ('manual', 'oidc_exchange')),
	CONSTRAINT "api_token_owner_check" CHECK ((kind = 'pat') = (user_id IS NOT NULL) AND (kind <> 'ci' OR project_id IS NOT NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "api_token_hash" ON "api_token" ("token_hash");--> statement-breakpoint
CREATE INDEX "api_token_org_recent" ON "api_token" ("org_id","created_at");--> statement-breakpoint
CREATE INDEX "api_token_project_recent" ON "api_token" ("project_id","created_at");--> statement-breakpoint
ALTER TABLE "api_token" ADD CONSTRAINT "api_token_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE CASCADE;