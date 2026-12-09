CREATE TABLE "instance_setting" (
	"key" text PRIMARY KEY,
	"value" jsonb NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "auth_user" ADD COLUMN "is_instance_admin" boolean DEFAULT false NOT NULL;