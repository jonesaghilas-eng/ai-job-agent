PRAGMA journal_mode=WAL;
PRAGMA synchronous=NORMAL;
PRAGMA foreign_keys=ON;
PRAGMA busy_timeout=5000;

CREATE UNIQUE INDEX IF NOT EXISTS "ApplyTask_one_active_per_user_job"
ON "ApplyTask" (user_id, job_id)
WHERE status IN (
  'QUEUED', 'PREPARING', 'BROWSER_RUNNING', 'RETRY_SCHEDULED',
  'BLOCKED_HUMAN', 'SUBMIT_UNVERIFIED'
);
