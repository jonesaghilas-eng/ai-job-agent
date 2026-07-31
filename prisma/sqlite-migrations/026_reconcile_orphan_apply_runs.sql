-- Preserve legacy ApplyTask history whose parent ApplyRun rows disappeared in
-- older beta builds. No task, answer, evidence or application row is deleted.
-- Reconstructed parents are immutable terminal audit containers and are never
-- eligible for worker pickup.
BEGIN IMMEDIATE;

INSERT INTO "ApplyRun" (
  "id",
  "user_id",
  "autopilot_run_id",
  "status",
  "mode",
  "speed_profile",
  "total",
  "submitted_count",
  "unverified_count",
  "blocked_count",
  "failed_count",
  "settings_json",
  "started_at",
  "ended_at",
  "updated_at"
)
SELECT
  task."apply_run_id",
  task."user_id",
  NULL,
  CASE
    WHEN SUM(CASE WHEN task."status" <> 'SUBMITTED_VERIFIED' THEN 1 ELSE 0 END) = 0
      THEN 'COMPLETED'
    ELSE 'COMPLETED_WITH_BLOCKERS'
  END,
  'RECOVERED_LEGACY',
  'SAFE_RECOVERY',
  COUNT(*),
  SUM(CASE WHEN task."status" = 'SUBMITTED_VERIFIED' THEN 1 ELSE 0 END),
  SUM(CASE WHEN task."status" IN ('SUBMITTED_UNVERIFIED', 'POSSIBLY_COMMITTED') THEN 1 ELSE 0 END),
  SUM(CASE WHEN task."status" = 'BLOCKED_HUMAN' THEN 1 ELSE 0 END),
  SUM(CASE WHEN task."status" IN ('FAILED', 'SKIPPED', 'UNKNOWN_EXTERNAL_STATE') THEN 1 ELSE 0 END),
  '{"recoveredLegacyParent":true,"reason":"MISSING_PARENT_RECONCILIATION_026"}',
  MIN(task."created_at"),
  MAX(task."updated_at"),
  MAX(task."updated_at")
FROM "ApplyTask" AS task
LEFT JOIN "ApplyRun" AS run ON run."id" = task."apply_run_id"
WHERE run."id" IS NULL
  AND task."apply_run_id" IS NOT NULL
  AND task."apply_run_id" <> ''
  AND task."user_id" IS NOT NULL
  AND task."user_id" <> ''
GROUP BY task."apply_run_id", task."user_id";

COMMIT;
