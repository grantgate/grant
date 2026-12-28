CREATE TABLE `audit_event` (
	`id` text PRIMARY KEY,
	`org_id` text NOT NULL,
	`seq` integer,
	`occurred_at` text NOT NULL,
	`actor_type` text NOT NULL,
	`actor_id` text NOT NULL,
	`ip` text,
	`user_agent` text,
	`action` text NOT NULL,
	`subject_type` text NOT NULL,
	`subject_id` text NOT NULL,
	`project_id` text,
	`payload` text DEFAULT '{}' NOT NULL,
	`prev_hash` text,
	`hash` text,
	`sealed_at` text,
	CONSTRAINT `fk_audit_event_org_id_auth_organization_id_fk` FOREIGN KEY (`org_id`) REFERENCES `auth_organization`(`id`) ON DELETE CASCADE,
	CONSTRAINT "audit_event_actor_type_check" CHECK(actor_type IN ('user', 'token', 'run_token', 'system', 'connection', 'agent')),
	CONSTRAINT "audit_event_seal_check" CHECK((seq IS NULL AND prev_hash IS NULL AND hash IS NULL AND sealed_at IS NULL)
    OR (seq IS NOT NULL AND prev_hash IS NOT NULL AND hash IS NOT NULL AND sealed_at IS NOT NULL)),
	CONSTRAINT "audit_event_payload_json" CHECK(json_valid(payload)),
	CONSTRAINT "audit_event_id_uuid" CHECK(typeof("id") = 'text' AND length("id") = 36 AND instr("id", char(0)) = 0
        AND "id" GLOB '????????-????-????-????-????????????'
        AND length(replace("id", '-', '')) = 32 AND "id" NOT GLOB '*[^0-9a-f-]*'),
	CONSTRAINT "audit_event_project_id_uuid" CHECK(project_id IS NULL OR (typeof("project_id") = 'text' AND length("project_id") = 36 AND instr("project_id", char(0)) = 0
        AND "project_id" GLOB '????????-????-????-????-????????????'
        AND length(replace("project_id", '-', '')) = 32 AND "project_id" NOT GLOB '*[^0-9a-f-]*')),
	CONSTRAINT "audit_event_seq_integer" CHECK(seq IS NULL OR typeof(seq) = 'integer'),
	CONSTRAINT "audit_event_occurred_at_check" CHECK(coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', "occurred_at", '+0 seconds') = "occurred_at"
        AND "occurred_at" >= '0001-01-01T00:00:00.000Z', 0)),
	CONSTRAINT "audit_event_sealed_at_check" CHECK(sealed_at IS NULL OR coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', "sealed_at", '+0 seconds') = "sealed_at"
        AND "sealed_at" >= '0001-01-01T00:00:00.000Z', 0))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `audit_event_org_seq` ON `audit_event` (`org_id`,`seq`);--> statement-breakpoint
CREATE INDEX `audit_event_recent` ON `audit_event` (`org_id`,`occurred_at`,`id`);--> statement-breakpoint
CREATE INDEX `audit_event_project` ON `audit_event` (`org_id`,`project_id`,`occurred_at`,`id`);--> statement-breakpoint
CREATE INDEX `audit_event_actor` ON `audit_event` (`org_id`,`actor_id`,`occurred_at`,`id`);--> statement-breakpoint
CREATE INDEX `audit_event_action` ON `audit_event` (`org_id`,`action`,`occurred_at`,`id`);--> statement-breakpoint
CREATE INDEX `audit_event_subject` ON `audit_event` (`org_id`,`subject_type`,`subject_id`);--> statement-breakpoint
CREATE INDEX `audit_event_unsealed` ON `audit_event` (`org_id`,`occurred_at`,`id`) WHERE hash IS NULL;
--> statement-breakpoint
-- Written by hand (drizzle-kit has no triggers): audit_event takes new rows alone. An INSERT OR REPLACE
-- would remove the row it conflicts with without firing the DELETE trigger below (SQLite does that unless
-- recursive_triggers is on), so the insert itself refuses an id or a sequence number that is already there.
CREATE TRIGGER `audit_event_insert_existing` BEFORE INSERT ON `audit_event`
FOR EACH ROW WHEN EXISTS (SELECT 1 FROM `audit_event` WHERE `id` = NEW.`id`)
    OR (NEW.`seq` IS NOT NULL
        AND EXISTS (SELECT 1 FROM `audit_event` WHERE `org_id` = NEW.`org_id` AND `seq` = NEW.`seq`))
BEGIN
    SELECT RAISE(ABORT, 'audit_event is append-only: a row with this id or sequence number is already there');
END;
--> statement-breakpoint
-- A row goes only with its organization: the foreign key's cascade deletes the events after the
-- organization row is gone, and deleting them while it is there is refused.
CREATE TRIGGER `audit_event_delete` BEFORE DELETE ON `audit_event`
FOR EACH ROW WHEN EXISTS (SELECT 1 FROM `auth_organization` WHERE `id` = OLD.`org_id`)
BEGIN
    SELECT RAISE(ABORT, 'audit_event is append-only: only deleting its organization deletes an event');
END;
--> statement-breakpoint
CREATE TRIGGER `audit_event_update_sealed` BEFORE UPDATE ON `audit_event`
FOR EACH ROW WHEN OLD.`hash` IS NOT NULL
BEGIN
    SELECT RAISE(ABORT, 'audit_event is append-only: a sealed row cannot be changed');
END;
--> statement-breakpoint
CREATE TRIGGER `audit_event_update_unsealed` BEFORE UPDATE ON `audit_event`
FOR EACH ROW WHEN OLD.`hash` IS NULL AND (
    NEW.`id` IS NOT OLD.`id`
    OR NEW.`org_id` IS NOT OLD.`org_id`
    OR NEW.`occurred_at` IS NOT OLD.`occurred_at`
    OR NEW.`actor_type` IS NOT OLD.`actor_type`
    OR NEW.`actor_id` IS NOT OLD.`actor_id`
    OR NEW.`ip` IS NOT OLD.`ip`
    OR NEW.`user_agent` IS NOT OLD.`user_agent`
    OR NEW.`action` IS NOT OLD.`action`
    OR NEW.`subject_type` IS NOT OLD.`subject_type`
    OR NEW.`subject_id` IS NOT OLD.`subject_id`
    OR NEW.`project_id` IS NOT OLD.`project_id`
    OR NEW.`payload` IS NOT OLD.`payload`
    -- UPDATE OR REPLACE would remove the row that holds the sequence number without firing the DELETE
    -- trigger, as INSERT OR REPLACE does, so a seal to a number that is taken is refused here too.
    OR (NEW.`seq` IS NOT NULL
        AND EXISTS (SELECT 1 FROM `audit_event`
                    WHERE `org_id` = NEW.`org_id` AND `seq` = NEW.`seq` AND `id` <> NEW.`id`))
)
BEGIN
    SELECT RAISE(ABORT, 'audit_event is append-only: a row with this sequence number is already there')
     WHERE NEW.`seq` IS NOT NULL
       AND EXISTS (SELECT 1 FROM `audit_event`
                   WHERE `org_id` = NEW.`org_id` AND `seq` = NEW.`seq` AND `id` <> NEW.`id`);
    SELECT RAISE(ABORT, 'audit_event is append-only: an unsealed row may only be sealed');
END;
