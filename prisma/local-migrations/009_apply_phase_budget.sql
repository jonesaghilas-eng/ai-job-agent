-- PostgreSQL compatibility migration for the durable browser phase budget.
ALTER TABLE "ApplyTask" ADD COLUMN IF NOT EXISTS "attempt_phase" text;
ALTER TABLE "ApplyTask" ADD COLUMN IF NOT EXISTS "phase_attempt_count" integer NOT NULL DEFAULT 0;
ALTER TABLE "ApplyTask" ADD COLUMN IF NOT EXISTS "phase_started_at" timestamptz;
ALTER TABLE "ApplyTask" ADD COLUMN IF NOT EXISTS "phase_deadline_at" timestamptz;
ALTER TABLE "ApplyTask" ADD COLUMN IF NOT EXISTS "last_progress_at" timestamptz;

CREATE INDEX IF NOT EXISTS "ApplyTask_status_phase_deadline_at_idx"
ON "ApplyTask"("status", "phase_deadline_at");

UPDATE "ApplyTask"
SET "last_progress_at" = "updated_at"
WHERE "last_progress_at" IS NULL;
