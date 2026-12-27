-- Reordered by hand. run before job, as the server's own transactions take them, so that an upgrade
-- cannot deadlock with a server still writing; and job_ready dropped last, so that reads of job
-- wait only for that.
CREATE INDEX "run_succeeded" ON "run" ("project_id","environment_id","finished_at","number") WHERE status = 'succeeded' AND finished_at IS NOT NULL;--> statement-breakpoint
CREATE INDEX "run_waiting" ON "run" ("org_id","created_at" DESC NULLS LAST) WHERE status = 'awaiting_approval' AND expires_at IS NOT NULL;--> statement-breakpoint
CREATE INDEX "job_lapsing" ON "job" ("locked_until") WHERE status = 'running';--> statement-breakpoint
CREATE INDEX "job_spent" ON "job" ("type") WHERE attempts >= max_attempts AND status IN ('pending', 'running');--> statement-breakpoint
CREATE INDEX "job_due" ON "job" ("type","priority" DESC NULLS LAST,"run_at") WHERE status = 'pending';--> statement-breakpoint
DROP INDEX "job_ready";