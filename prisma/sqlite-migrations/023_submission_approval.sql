-- SubmissionApproval: REVIEW_EACH creates exactly one row per job per
-- application run. AUTONOMOUS mode never creates rows. A policy version
-- mismatch on approval is rejected by the application layer, not the DB.
BEGIN IMMEDIATE;

CREATE TABLE IF NOT EXISTS "SubmissionApproval" (
  "id"                  TEXT NOT NULL PRIMARY KEY,
  "user_id"             TEXT NOT NULL,
  "application_run_id"  TEXT NOT NULL,
  "job_id"              TEXT NOT NULL,
  "assessment_id"       TEXT NOT NULL,
  "profile_snapshot_id" TEXT NOT NULL,
  "document_hash"       TEXT NOT NULL DEFAULT '',
  "form_hash"           TEXT NOT NULL DEFAULT '',
  "policy_hash"         TEXT NOT NULL DEFAULT '',
  "status"              TEXT NOT NULL DEFAULT 'PENDING',
  "approved_at"         DATETIME,
  "rejected_at"         DATETIME,
  "created_at"          DATETIME NOT NULL DEFAULT (datetime('now')),
  "updated_at"          DATETIME NOT NULL DEFAULT (datetime('now'))
);

CREATE UNIQUE INDEX IF NOT EXISTS "SubmissionApproval_user_id_application_run_id_job_id_key"
  ON "SubmissionApproval"("user_id", "application_run_id", "job_id");

CREATE INDEX IF NOT EXISTS "SubmissionApproval_user_id_status_created_at_idx"
  ON "SubmissionApproval"("user_id", "status", "created_at");

COMMIT;
