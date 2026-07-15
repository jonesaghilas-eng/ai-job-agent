CREATE TEMP TABLE nexus_duplicate_apply_tasks ON COMMIT DROP AS
SELECT id, job_id, apply_run_id
FROM (
  SELECT
    id,
    job_id,
    apply_run_id,
    row_number() OVER (
      PARTITION BY user_id, job_id
      ORDER BY
        CASE status
          WHEN 'SUBMIT_UNVERIFIED' THEN 0
          WHEN 'BROWSER_RUNNING' THEN 1
          WHEN 'BLOCKED_HUMAN' THEN 2
          WHEN 'RETRY_SCHEDULED' THEN 3
          WHEN 'PREPARING' THEN 4
          ELSE 5
        END,
        updated_at DESC,
        id DESC
    ) AS position
  FROM "ApplyTask"
  WHERE status IN (
    'QUEUED', 'PREPARING', 'BROWSER_RUNNING', 'RETRY_SCHEDULED',
    'BLOCKED_HUMAN', 'SUBMIT_UNVERIFIED'
  )
) ranked
WHERE position > 1;

INSERT INTO "JobEvent" (id, user_id, job_key, type, payload, source, occurred_at)
SELECT
  gen_random_uuid()::text,
  task.user_id,
  task.job_id,
  'WORKER_STEP',
  jsonb_build_object(
    'step', 'Dubblett-task arkiverad',
    'detail', 'Köintegritetsmigration behöll en aktiv task och arkiverade denna dubblett.',
    'taskId', task.id,
    'previousStatus', task.status
  ),
  'migration:001_queue_integrity',
  now()
FROM "ApplyTask" task
JOIN nexus_duplicate_apply_tasks duplicate ON duplicate.id = task.id;

UPDATE "ApplyTask" task
SET
  status = 'SKIPPED',
  phase = 'DUPLICATE_TASK_RECONCILED',
  lease_until = NULL,
  worker_id = NULL,
  next_attempt_at = NULL,
  last_error = 'Arkiverad dubblett; en annan task äger samma jobb.'
FROM nexus_duplicate_apply_tasks duplicate
WHERE task.id = duplicate.id;

UPDATE "SubmissionIntent" intent
SET
  status = 'RECOVERING',
  last_error = COALESCE(intent.last_error, 'Äldre osäker submit väntar på verifiering.')
FROM "Job" job
WHERE intent.job_key = job.id
  AND intent.status = 'FAILED'
  AND job.status = 'SUBMIT_UNVERIFIED';

CREATE UNIQUE INDEX IF NOT EXISTS "ApplyTask_one_active_per_user_job"
ON "ApplyTask" (user_id, job_id)
WHERE status IN (
  'QUEUED', 'PREPARING', 'BROWSER_RUNNING', 'RETRY_SCHEDULED',
  'BLOCKED_HUMAN', 'SUBMIT_UNVERIFIED'
);

WITH counts AS (
  SELECT
    apply_run_id,
    count(*)::int AS total,
    count(*) FILTER (WHERE status = 'SUBMITTED_VERIFIED')::int AS submitted,
    count(*) FILTER (WHERE status = 'SUBMIT_UNVERIFIED')::int AS unverified,
    count(*) FILTER (WHERE status = 'BLOCKED_HUMAN')::int AS blocked,
    count(*) FILTER (WHERE status = 'FAILED')::int AS failed,
    count(*) FILTER (WHERE status IN ('QUEUED', 'PREPARING', 'BROWSER_RUNNING', 'RETRY_SCHEDULED'))::int AS running
  FROM "ApplyTask"
  GROUP BY apply_run_id
)
UPDATE "ApplyRun" run
SET
  total = counts.total,
  submitted_count = counts.submitted,
  unverified_count = counts.unverified,
  blocked_count = counts.blocked,
  failed_count = counts.failed,
  status = CASE
    WHEN counts.running > 0 THEN 'RUNNING'
    WHEN counts.submitted > 0 OR counts.unverified > 0 THEN 'COMPLETED'
    WHEN counts.blocked > 0 THEN 'PAUSED'
    ELSE 'FAILED'
  END,
  ended_at = CASE WHEN counts.running > 0 THEN NULL ELSE COALESCE(run.ended_at, now()) END
FROM counts
WHERE run.id = counts.apply_run_id;
