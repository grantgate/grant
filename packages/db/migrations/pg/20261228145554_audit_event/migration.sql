CREATE TABLE "audit_event" (
	"id" uuid PRIMARY KEY,
	"org_id" uuid NOT NULL,
	"seq" bigint,
	"occurred_at" timestamp(3) with time zone NOT NULL,
	"actor_type" text NOT NULL,
	"actor_id" text NOT NULL,
	"ip" text,
	"user_agent" text,
	"action" text NOT NULL,
	"subject_type" text NOT NULL,
	"subject_id" text NOT NULL,
	"project_id" uuid,
	"payload" jsonb DEFAULT '{}' NOT NULL,
	"prev_hash" text,
	"hash" text,
	"sealed_at" timestamp(3) with time zone,
	CONSTRAINT "audit_event_actor_type_check" CHECK (actor_type IN ('user', 'token', 'run_token', 'system', 'connection', 'agent')),
	CONSTRAINT "audit_event_seal_check" CHECK ((seq IS NULL AND prev_hash IS NULL AND hash IS NULL AND sealed_at IS NULL)
    OR (seq IS NOT NULL AND prev_hash IS NOT NULL AND hash IS NOT NULL AND sealed_at IS NOT NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "audit_event_org_seq" ON "audit_event" ("org_id","seq");--> statement-breakpoint
CREATE INDEX "audit_event_recent" ON "audit_event" ("org_id","occurred_at","id");--> statement-breakpoint
CREATE INDEX "audit_event_project" ON "audit_event" ("org_id","project_id","occurred_at","id");--> statement-breakpoint
CREATE INDEX "audit_event_actor" ON "audit_event" ("org_id","actor_id","occurred_at","id");--> statement-breakpoint
CREATE INDEX "audit_event_action" ON "audit_event" ("org_id","action","occurred_at","id");--> statement-breakpoint
CREATE INDEX "audit_event_subject" ON "audit_event" ("org_id","subject_type","subject_id");--> statement-breakpoint
CREATE INDEX "audit_event_unsealed" ON "audit_event" ("org_id","occurred_at","id") WHERE hash IS NULL;--> statement-breakpoint
ALTER TABLE "audit_event" ADD CONSTRAINT "audit_event_org_id_auth_organization_id_fkey" FOREIGN KEY ("org_id") REFERENCES "auth_organization"("id") ON DELETE CASCADE;
--> statement-breakpoint
-- Written by hand (drizzle-kit has no triggers): audit_event takes new rows alone. The functions pin
-- search_path, and name auth_organization in the schema the trigger's own table is in, as the migrations
-- create both tables unqualified in one schema.
CREATE FUNCTION "audit_event_refuse_delete"() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    organization_there boolean;
BEGIN
    EXECUTE format('SELECT EXISTS (SELECT 1 FROM %I."auth_organization" WHERE "id" = $1)', TG_TABLE_SCHEMA)
        INTO organization_there USING OLD."org_id";
    IF organization_there THEN
        RAISE EXCEPTION 'audit_event is append-only: only deleting its organization deletes an event';
    END IF;
    RETURN OLD;
END
$$;
--> statement-breakpoint
-- The cascade deletes the events after the organization row is gone, so it passes; a direct DELETE does not.
CREATE TRIGGER "audit_event_delete" BEFORE DELETE ON "audit_event"
FOR EACH ROW EXECUTE FUNCTION "audit_event_refuse_delete"();
--> statement-breakpoint
CREATE FUNCTION "audit_event_refuse_update"() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF OLD."hash" IS NOT NULL THEN
        RAISE EXCEPTION 'audit_event is append-only: a sealed row cannot be changed';
    END IF;
    IF NEW."id" IS DISTINCT FROM OLD."id"
        OR NEW."org_id" IS DISTINCT FROM OLD."org_id"
        OR NEW."occurred_at" IS DISTINCT FROM OLD."occurred_at"
        OR NEW."actor_type" IS DISTINCT FROM OLD."actor_type"
        OR NEW."actor_id" IS DISTINCT FROM OLD."actor_id"
        OR NEW."ip" IS DISTINCT FROM OLD."ip"
        OR NEW."user_agent" IS DISTINCT FROM OLD."user_agent"
        OR NEW."action" IS DISTINCT FROM OLD."action"
        OR NEW."subject_type" IS DISTINCT FROM OLD."subject_type"
        OR NEW."subject_id" IS DISTINCT FROM OLD."subject_id"
        OR NEW."project_id" IS DISTINCT FROM OLD."project_id"
        OR NEW."payload" IS DISTINCT FROM OLD."payload"
    THEN
        RAISE EXCEPTION 'audit_event is append-only: an unsealed row may only be sealed';
    END IF;
    RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER "audit_event_update" BEFORE UPDATE ON "audit_event"
FOR EACH ROW EXECUTE FUNCTION "audit_event_refuse_update"();
--> statement-breakpoint
CREATE FUNCTION "audit_event_refuse_truncate"() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    RAISE EXCEPTION 'audit_event is append-only: it cannot be truncated';
    RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER "audit_event_truncate" BEFORE TRUNCATE ON "audit_event"
FOR EACH STATEMENT EXECUTE FUNCTION "audit_event_refuse_truncate"();
