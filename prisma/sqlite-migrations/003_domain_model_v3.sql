-- Migration 003: Domain model v3 — backfill data
-- Schema structure (Mission, TaskAttempt, SubmissionEvidence tables and new
-- User columns) is created by `prisma db push`. This migration only backfills
-- historical data: one Mission per existing AgentRun/ApplyRun and links them.
-- Applied by mac-app/apply-local-migrations.sh
--
-- Guarded to run on existing DBs where these columns exist and no-op on clean DBs.

CREATE TABLE IF NOT EXISTS "Mission" (
  "id" TEXT PRIMARY KEY,
  "user_id" TEXT,
  "type" TEXT,
  "status" TEXT,
  "mandate" TEXT,
  "time_budget_ms" INTEGER,
  "autonomy_level" TEXT,
  "instructions" TEXT,
  "outcome_summary" TEXT,
  "started_at" DATETIME,
  "ended_at" DATETIME,
  "created_at" DATETIME,
  "updated_at" DATETIME
);

-- Backfill: create a Mission for each existing AgentRun.
INSERT OR IGNORE INTO "Mission" ("id", "user_id", "type", "status", "time_budget_ms", "started_at", "ended_at", "created_at", "updated_at")
SELECT
    "id" || '-mission',
    "user_id",
    'SEARCH',
    CASE "status"
        WHEN 'COMPLETED' THEN 'COMPLETED'
        WHEN 'PARTIAL' THEN 'COMPLETED_WITH_BLOCKERS'
        WHEN 'FAILED' THEN 'FAILED_SYSTEM'
        ELSE 'RUNNING'
    END,
    COALESCE("time_budget_ms", 50000),
    "started_at",
    "ended_at",
    "started_at",
    COALESCE("ended_at", "started_at")
FROM "AgentRun"
WHERE EXISTS (SELECT 1 FROM pragma_table_info('AgentRun') WHERE name = 'mission_id')
  AND NOT EXISTS (SELECT 1 FROM "Mission" WHERE "Mission"."id" = "AgentRun"."id" || '-mission');

-- Backfill: create a Mission for each existing ApplyRun.
INSERT OR IGNORE INTO "Mission" ("id", "user_id", "type", "status", "time_budget_ms", "started_at", "ended_at", "created_at", "updated_at")
SELECT
    "id" || '-mission',
    "user_id",
    'APPLY',
    CASE "status"
        WHEN 'COMPLETED' THEN 'COMPLETED'
        WHEN 'PAUSED' THEN 'COMPLETED_WITH_BLOCKERS'
        WHEN 'FAILED' THEN 'FAILED_SYSTEM'
        ELSE 'RUNNING'
    END,
    300000,
    "started_at",
    "ended_at",
    "started_at",
    COALESCE("ended_at", "started_at")
FROM "ApplyRun"
WHERE EXISTS (SELECT 1 FROM pragma_table_info('ApplyRun') WHERE name = 'mission_id')
  AND NOT EXISTS (SELECT 1 FROM "Mission" WHERE "Mission"."id" = "ApplyRun"."id" || '-mission');

-- Note: the legacy `mission_id` columns on AgentRun/ApplyRun are not updated
-- here. The Mission table is dropped in migration 004, so the link is no
-- longer required. The INSERT statements above are guarded by `pragma_table_info`
-- and become no-ops on clean databases.
