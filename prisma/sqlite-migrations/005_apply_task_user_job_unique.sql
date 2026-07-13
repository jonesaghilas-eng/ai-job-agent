-- Migration 005: Replace the per-run ApplyTask unique constraint with the
-- active-state partial unique index on (user_id, job_id).
--
-- The old Prisma schema declared `@@unique([apply_run_id, job_id])`, which only
-- prevents duplicate tasks inside one ApplyRun. The correct guard is per-user,
-- per-job for active tasks, so the worker cannot accidentally lease two active
-- tasks for the same job across different runs.
--
-- This migration is idempotent and safe to re-run.

-- Remove the old per-run unique index if it was created by a previous schema.
DROP INDEX IF EXISTS "ApplyTask_apply_run_id_job_id_key";

-- Ensure the active-state partial unique index exists.
-- This supersedes any per-run or global unique constraint.
CREATE UNIQUE INDEX IF NOT EXISTS "ApplyTask_one_active_per_user_job"
ON "ApplyTask" (user_id, job_id)
WHERE status IN (
  'QUEUED', 'PREPARING', 'BROWSER_RUNNING', 'RETRY_SCHEDULED',
  'BLOCKED_HUMAN', 'SUBMIT_UNVERIFIED'
);
