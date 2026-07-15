-- Migration 004: Drop unused Mission and TaskAttempt tables (v3.1 cleanup).
-- The `mission_id` columns on AgentRun/ApplyRun are left untouched because
-- SQLite's ALTER TABLE DROP COLUMN requires table recreation; the Prisma client
-- no longer references them so they are effectively dead.
-- Applied by mac-app/apply-local-migrations.sh

PRAGMA foreign_keys = OFF;
DROP TABLE IF EXISTS "Mission";
DROP TABLE IF EXISTS "TaskAttempt";
DROP INDEX IF EXISTS "AgentRun_mission_id_idx";
DROP INDEX IF EXISTS "ApplyRun_mission_id_idx";
PRAGMA foreign_keys = ON;
