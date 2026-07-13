-- Migration 006: Worker state persistence for the local apply worker.
--
-- The worker keeps small amounts of runtime state (cooldowns, per-job run
-- timestamps) in memory for speed. This table is the durable backing for that
-- state so it survives worker restarts.
--
-- This migration is idempotent and safe to re-run.

CREATE TABLE IF NOT EXISTS "WorkerState" (
    "key" TEXT NOT NULL PRIMARY KEY,
    "value" TEXT NOT NULL,
    "updated_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Keep updated_at fresh automatically on every write.
CREATE TRIGGER IF NOT EXISTS "WorkerState_updated_at_trigger"
AFTER UPDATE ON "WorkerState"
FOR EACH ROW
BEGIN
    UPDATE "WorkerState" SET "updated_at" = CURRENT_TIMESTAMP WHERE "key" = NEW."key";
END;
