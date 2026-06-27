-- Per-user isolation (Slice 2). Add user_id to all work tables, scope uniqueness
-- and the run-lock per user, and backfill existing rows to the owner. Idempotent.

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['Job','AgentRun','Application','AiLog','JobEvent','Waitpoint','SubmissionIntent','RunCost','DeadLetter','SourceRun']
  LOOP
    EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS "user_id" text NOT NULL DEFAULT ''''', t);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I ON %I("user_id")', t || '_user_id_idx', t);
  END LOOP;
END $$;

-- Backfill every existing row to the owner so their current workspace carries over.
UPDATE "Job"              SET user_id = 'cf99c52c-dc84-465f-ad06-c757896fd919' WHERE user_id = '';
UPDATE "AgentRun"         SET user_id = 'cf99c52c-dc84-465f-ad06-c757896fd919' WHERE user_id = '';
UPDATE "Application"      SET user_id = 'cf99c52c-dc84-465f-ad06-c757896fd919' WHERE user_id = '';
UPDATE "AiLog"            SET user_id = 'cf99c52c-dc84-465f-ad06-c757896fd919' WHERE user_id = '';
UPDATE "JobEvent"         SET user_id = 'cf99c52c-dc84-465f-ad06-c757896fd919' WHERE user_id = '';
UPDATE "Waitpoint"        SET user_id = 'cf99c52c-dc84-465f-ad06-c757896fd919' WHERE user_id = '';
UPDATE "SubmissionIntent" SET user_id = 'cf99c52c-dc84-465f-ad06-c757896fd919' WHERE user_id = '';
UPDATE "RunCost"          SET user_id = 'cf99c52c-dc84-465f-ad06-c757896fd919' WHERE user_id = '';
UPDATE "DeadLetter"       SET user_id = 'cf99c52c-dc84-465f-ad06-c757896fd919' WHERE user_id = '';
UPDATE "SourceRun"        SET user_id = 'cf99c52c-dc84-465f-ad06-c757896fd919' WHERE user_id = '';

-- Jobs are unique per user (the same posting URL can recur across users).
DROP INDEX IF EXISTS "Job_url_key";
ALTER TABLE "Job" DROP CONSTRAINT IF EXISTS "Job_url_key";
CREATE UNIQUE INDEX IF NOT EXISTS "Job_user_id_url_key" ON "Job"("user_id", "url");

-- Per-user run lock: at most one RUNNING AgentRun per user (was global/none).
UPDATE "AgentRun" SET status = 'FAILED', ended_at = now() WHERE status = 'RUNNING';
CREATE UNIQUE INDEX IF NOT EXISTS "AgentRun_one_running_per_user"
  ON "AgentRun"("user_id") WHERE status = 'RUNNING';
