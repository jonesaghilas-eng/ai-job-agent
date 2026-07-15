-- Browser tasks get a retry budget per failed phase and a persisted progress
-- deadline. This lets a restarted worker distinguish a slow live task from one
-- that has genuinely stagnated.
ALTER TABLE "ApplyTask" ADD COLUMN "attempt_phase" TEXT;
ALTER TABLE "ApplyTask" ADD COLUMN "phase_attempt_count" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "ApplyTask" ADD COLUMN "phase_started_at" DATETIME;
ALTER TABLE "ApplyTask" ADD COLUMN "phase_deadline_at" DATETIME;
ALTER TABLE "ApplyTask" ADD COLUMN "last_progress_at" DATETIME;

CREATE INDEX "ApplyTask_status_phase_deadline_at_idx"
ON "ApplyTask"("status", "phase_deadline_at");

UPDATE "ApplyTask"
SET "last_progress_at" = "updated_at"
WHERE "last_progress_at" IS NULL;
