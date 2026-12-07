CREATE TABLE "auth_account" (
	"id" uuid PRIMARY KEY,
	"account_id" text NOT NULL,
	"provider_id" text NOT NULL,
	"user_id" uuid NOT NULL,
	"access_token" text,
	"refresh_token" text,
	"id_token" text,
	"access_token_expires_at" timestamp with time zone,
	"refresh_token_expires_at" timestamp with time zone,
	"scope" text,
	"password" text,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "auth_invitation" (
	"id" uuid PRIMARY KEY,
	"organization_id" uuid NOT NULL,
	"email" text NOT NULL,
	"role" text,
	"team_id" uuid,
	"status" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"inviter_id" uuid NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "auth_member" (
	"id" uuid PRIMARY KEY,
	"organization_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"role" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "auth_organization" (
	"id" uuid PRIMARY KEY,
	"name" text NOT NULL,
	"slug" text NOT NULL,
	"logo" text,
	"metadata" text,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "auth_passkey" (
	"id" uuid PRIMARY KEY,
	"name" text,
	"public_key" text NOT NULL,
	"user_id" uuid NOT NULL,
	"credential_id" text NOT NULL,
	"counter" integer NOT NULL,
	"device_type" text NOT NULL,
	"backed_up" boolean NOT NULL,
	"transports" text,
	"aaguid" text,
	"created_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "auth_session" (
	"id" uuid PRIMARY KEY,
	"token" text NOT NULL,
	"user_id" uuid NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"ip_address" text,
	"user_agent" text,
	"active_organization_id" uuid,
	"active_team_id" uuid,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "auth_team" (
	"id" uuid PRIMARY KEY,
	"name" text NOT NULL,
	"organization_id" uuid NOT NULL,
	"member_count" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "auth_team_member" (
	"id" uuid PRIMARY KEY,
	"team_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"membership_key" text,
	"created_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "auth_user" (
	"id" uuid PRIMARY KEY,
	"name" text NOT NULL,
	"email" text NOT NULL,
	"email_verified" boolean DEFAULT false NOT NULL,
	"image" text,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "auth_verification" (
	"id" uuid PRIMARY KEY,
	"identifier" text NOT NULL,
	"value" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE INDEX "auth_account_user" ON "auth_account" ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "auth_account_provider" ON "auth_account" ("provider_id","account_id");--> statement-breakpoint
CREATE INDEX "auth_invitation_org" ON "auth_invitation" ("organization_id");--> statement-breakpoint
CREATE INDEX "auth_invitation_email" ON "auth_invitation" ("email");--> statement-breakpoint
CREATE UNIQUE INDEX "auth_member_org_user" ON "auth_member" ("organization_id","user_id");--> statement-breakpoint
CREATE INDEX "auth_member_user" ON "auth_member" ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "auth_organization_slug" ON "auth_organization" ("slug");--> statement-breakpoint
CREATE INDEX "auth_passkey_user" ON "auth_passkey" ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "auth_passkey_credential" ON "auth_passkey" ("credential_id");--> statement-breakpoint
CREATE UNIQUE INDEX "auth_session_token" ON "auth_session" ("token");--> statement-breakpoint
CREATE INDEX "auth_session_user" ON "auth_session" ("user_id");--> statement-breakpoint
CREATE INDEX "auth_team_org" ON "auth_team" ("organization_id");--> statement-breakpoint
CREATE INDEX "auth_team_member_team" ON "auth_team_member" ("team_id");--> statement-breakpoint
CREATE INDEX "auth_team_member_user" ON "auth_team_member" ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "auth_team_member_key" ON "auth_team_member" ("membership_key");--> statement-breakpoint
CREATE UNIQUE INDEX "auth_user_email" ON "auth_user" ("email");--> statement-breakpoint
CREATE INDEX "auth_verification_identifier" ON "auth_verification" ("identifier");--> statement-breakpoint
ALTER TABLE "auth_account" ADD CONSTRAINT "auth_account_user_id_auth_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth_user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "auth_invitation" ADD CONSTRAINT "auth_invitation_organization_id_auth_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth_organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "auth_invitation" ADD CONSTRAINT "auth_invitation_inviter_id_auth_user_id_fkey" FOREIGN KEY ("inviter_id") REFERENCES "auth_user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "auth_member" ADD CONSTRAINT "auth_member_organization_id_auth_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth_organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "auth_member" ADD CONSTRAINT "auth_member_user_id_auth_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth_user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "auth_passkey" ADD CONSTRAINT "auth_passkey_user_id_auth_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth_user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "auth_session" ADD CONSTRAINT "auth_session_user_id_auth_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth_user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "auth_team" ADD CONSTRAINT "auth_team_organization_id_auth_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth_organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "auth_team_member" ADD CONSTRAINT "auth_team_member_team_id_auth_team_id_fkey" FOREIGN KEY ("team_id") REFERENCES "auth_team"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "auth_team_member" ADD CONSTRAINT "auth_team_member_user_id_auth_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth_user"("id") ON DELETE CASCADE;