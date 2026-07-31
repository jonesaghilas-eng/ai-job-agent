-- Durable user-started sessions, application queue, broker receipts, model
-- attempts and immutable application audit records for the local beta.
BEGIN IMMEDIATE;

ALTER TABLE "AutopilotRun" ADD COLUMN "automation_session_id" TEXT;
CREATE INDEX "AutopilotRun_user_id_automation_session_id_created_at_idx"
  ON "AutopilotRun"("user_id", "automation_session_id", "created_at");

CREATE TABLE "AutomationSession" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "user_id" TEXT NOT NULL,
  "mode" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'CREATED',
  "duration_minutes" INTEGER NOT NULL DEFAULT 60,
  "deadline_at" DATETIME NOT NULL,
  "policy_hash" TEXT NOT NULL,
  "profile_snapshot_id" TEXT,
  "daily_verified_limit" INTEGER NOT NULL DEFAULT 3,
  "budget_usd" REAL NOT NULL DEFAULT 0.01,
  "vision_budget_usd" REAL NOT NULL DEFAULT 0.005,
  "spent_usd" REAL NOT NULL DEFAULT 0,
  "cancel_epoch" INTEGER NOT NULL DEFAULT 0,
  "capabilities" JSONB NOT NULL,
  "started_at" DATETIME,
  "ended_at" DATETIME,
  "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" DATETIME NOT NULL
);
CREATE INDEX "AutomationSession_user_id_status_created_at_idx" ON "AutomationSession"("user_id", "status", "created_at");
CREATE INDEX "AutomationSession_deadline_at_idx" ON "AutomationSession"("deadline_at");

CREATE TABLE "ApplicationQueueItem" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "user_id" TEXT NOT NULL,
  "job_id" TEXT NOT NULL,
  "discovery_run_id" TEXT,
  "assessment_id" TEXT,
  "application_run_id" TEXT,
  "position" INTEGER NOT NULL DEFAULT 0,
  "status" TEXT NOT NULL DEFAULT 'QUEUED',
  "readiness" JSONB NOT NULL,
  "added_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" DATETIME NOT NULL
);
CREATE UNIQUE INDEX "ApplicationQueueItem_user_id_job_id_key" ON "ApplicationQueueItem"("user_id", "job_id");
CREATE INDEX "ApplicationQueueItem_user_id_status_position_idx" ON "ApplicationQueueItem"("user_id", "status", "position");
CREATE INDEX "ApplicationQueueItem_application_run_id_idx" ON "ApplicationQueueItem"("application_run_id");

CREATE TABLE "PreparedBrowserAction" (
  "id" TEXT NOT NULL PRIMARY KEY, "user_id" TEXT NOT NULL, "apply_task_id" TEXT NOT NULL,
  "external_agent_run_id" TEXT, "attempt_key" TEXT NOT NULL, "engine" TEXT NOT NULL,
  "kind" TEXT NOT NULL, "semantic_locator" JSONB NOT NULL, "current_origin" TEXT NOT NULL,
  "expected_dom_fingerprint" TEXT NOT NULL, "field_ref" TEXT, "purpose" TEXT NOT NULL,
  "evidence_hash" TEXT NOT NULL, "risk_class" TEXT NOT NULL, "status" TEXT NOT NULL DEFAULT 'PROPOSED',
  "worker_id" TEXT NOT NULL, "lease_id" TEXT NOT NULL, "fence_token_hash" TEXT NOT NULL,
  "fence_generation" INTEGER NOT NULL, "cancel_epoch" INTEGER NOT NULL, "expires_at" DATETIME NOT NULL,
  "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, "updated_at" DATETIME NOT NULL
);
CREATE UNIQUE INDEX "PreparedBrowserAction_user_id_attempt_key_evidence_hash_key" ON "PreparedBrowserAction"("user_id", "attempt_key", "evidence_hash");
CREATE INDEX "PreparedBrowserAction_user_id_apply_task_id_status_idx" ON "PreparedBrowserAction"("user_id", "apply_task_id", "status");

CREATE TABLE "BrowserActionReceipt" (
  "id" TEXT NOT NULL PRIMARY KEY, "user_id" TEXT NOT NULL, "proposal_id" TEXT NOT NULL,
  "decision" TEXT NOT NULL, "execution_status" TEXT NOT NULL, "resulting_origin" TEXT,
  "dom_fingerprint" TEXT, "progress_hash" TEXT, "evidence_hash" TEXT NOT NULL,
  "error_code" TEXT, "executed_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "BrowserActionReceipt_user_id_proposal_id_key" ON "BrowserActionReceipt"("user_id", "proposal_id");
CREATE INDEX "BrowserActionReceipt_user_id_executed_at_idx" ON "BrowserActionReceipt"("user_id", "executed_at");

CREATE TABLE "ModelCallAttempt" (
  "id" TEXT NOT NULL PRIMARY KEY, "user_id" TEXT NOT NULL, "run_id" TEXT NOT NULL,
  "call_attempt_key" TEXT NOT NULL, "task_kind" TEXT NOT NULL, "model" TEXT NOT NULL,
  "provider" TEXT NOT NULL DEFAULT 'openrouter', "status" TEXT NOT NULL DEFAULT 'RESERVED',
  "reservation_id" TEXT, "reserved_usd" REAL NOT NULL, "actual_usd" REAL,
  "provider_request_id" TEXT, "provider_reported_model" TEXT, "input_tokens" INTEGER NOT NULL DEFAULT 0,
  "output_tokens" INTEGER NOT NULL DEFAULT 0, "dispatched_at" DATETIME, "reconciled_at" DATETIME,
  "error_code" TEXT, "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, "updated_at" DATETIME NOT NULL
);
CREATE UNIQUE INDEX "ModelCallAttempt_user_id_call_attempt_key_key" ON "ModelCallAttempt"("user_id", "call_attempt_key");
CREATE INDEX "ModelCallAttempt_user_id_status_created_at_idx" ON "ModelCallAttempt"("user_id", "status", "created_at");
CREATE INDEX "ModelCallAttempt_run_id_idx" ON "ModelCallAttempt"("run_id");

CREATE TABLE "CandidateFactRevision" (
  "id" TEXT NOT NULL PRIMARY KEY, "user_id" TEXT NOT NULL, "fact_id" TEXT NOT NULL,
  "revision" INTEGER NOT NULL, "key" TEXT NOT NULL, "value" JSONB, "ciphertext" TEXT,
  "scope" TEXT NOT NULL DEFAULT 'GLOBAL', "scope_key" TEXT NOT NULL DEFAULT '',
  "status" TEXT NOT NULL DEFAULT 'PROPOSED', "source" TEXT NOT NULL, "confidence" REAL NOT NULL DEFAULT 0.5,
  "sensitivity" TEXT NOT NULL DEFAULT 'NORMAL', "signature" TEXT NOT NULL, "use_count" INTEGER NOT NULL DEFAULT 0,
  "last_used_at" DATETIME, "valid_from" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "valid_to" DATETIME, "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "CandidateFactRevision_user_id_fact_id_revision_key" ON "CandidateFactRevision"("user_id", "fact_id", "revision");
CREATE UNIQUE INDEX "CandidateFactRevision_user_id_signature_key" ON "CandidateFactRevision"("user_id", "signature");
CREATE INDEX "CandidateFactRevision_user_id_key_status_idx" ON "CandidateFactRevision"("user_id", "key", "status");

CREATE TABLE "CandidateAnswerRevision" (
  "id" TEXT NOT NULL PRIMARY KEY, "user_id" TEXT NOT NULL, "answer_id" TEXT NOT NULL,
  "revision" INTEGER NOT NULL, "key" TEXT NOT NULL, "canonical_question" TEXT NOT NULL,
  "answer" JSONB, "ciphertext" TEXT, "scope" TEXT NOT NULL DEFAULT 'GLOBAL', "scope_key" TEXT NOT NULL DEFAULT '',
  "status" TEXT NOT NULL DEFAULT 'PROPOSED', "source" TEXT NOT NULL, "confidence" REAL NOT NULL DEFAULT 0.5,
  "sensitivity" TEXT NOT NULL DEFAULT 'NORMAL', "signature" TEXT NOT NULL, "use_count" INTEGER NOT NULL DEFAULT 0,
  "last_used_at" DATETIME, "valid_from" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "valid_to" DATETIME, "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "CandidateAnswerRevision_user_id_answer_id_revision_key" ON "CandidateAnswerRevision"("user_id", "answer_id", "revision");
CREATE UNIQUE INDEX "CandidateAnswerRevision_user_id_signature_key" ON "CandidateAnswerRevision"("user_id", "signature");
CREATE INDEX "CandidateAnswerRevision_user_id_key_status_idx" ON "CandidateAnswerRevision"("user_id", "key", "status");

CREATE TABLE "ApplicationFieldAudit" (
  "id" TEXT NOT NULL PRIMARY KEY, "user_id" TEXT NOT NULL, "job_id" TEXT NOT NULL,
  "apply_task_id" TEXT NOT NULL, "attempt_key" TEXT NOT NULL, "field_fingerprint" TEXT NOT NULL,
  "field_label" TEXT NOT NULL, "display_value" TEXT, "encrypted_value" TEXT, "answer_hash" TEXT NOT NULL,
  "fact_revision_id" TEXT, "answer_revision_id" TEXT, "sensitivity" TEXT NOT NULL DEFAULT 'NORMAL',
  "action" TEXT NOT NULL, "worker_id" TEXT NOT NULL, "fence_generation" INTEGER NOT NULL,
  "occurred_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "ApplicationFieldAudit_user_id_apply_task_id_attempt_key_field_fingerprint_key" ON "ApplicationFieldAudit"("user_id", "apply_task_id", "attempt_key", "field_fingerprint");
CREATE INDEX "ApplicationFieldAudit_user_id_job_id_occurred_at_idx" ON "ApplicationFieldAudit"("user_id", "job_id", "occurred_at");

CREATE TABLE "ApplicationArtifactAudit" (
  "id" TEXT NOT NULL PRIMARY KEY, "user_id" TEXT NOT NULL, "job_id" TEXT NOT NULL,
  "apply_task_id" TEXT, "kind" TEXT NOT NULL, "content_hash" TEXT NOT NULL,
  "job_content_hash" TEXT NOT NULL, "profile_snapshot_id" TEXT, "model" TEXT, "prompt_version" TEXT,
  "claim_to_fact" JSONB NOT NULL, "content" TEXT, "encrypted_content" TEXT,
  "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "ApplicationArtifactAudit_user_id_job_id_kind_content_hash_key" ON "ApplicationArtifactAudit"("user_id", "job_id", "kind", "content_hash");
CREATE INDEX "ApplicationArtifactAudit_user_id_job_id_created_at_idx" ON "ApplicationArtifactAudit"("user_id", "job_id", "created_at");

CREATE TABLE "PortalAccountEvent" (
  "id" TEXT NOT NULL PRIMARY KEY, "user_id" TEXT NOT NULL, "job_id" TEXT, "apply_task_id" TEXT,
  "origin" TEXT NOT NULL, "account_email" TEXT, "event_type" TEXT NOT NULL, "status" TEXT NOT NULL,
  "terms_url" TEXT, "terms_hash" TEXT, "evidence_hash" TEXT,
  "occurred_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "PortalAccountEvent_user_id_origin_occurred_at_idx" ON "PortalAccountEvent"("user_id", "origin", "occurred_at");
CREATE INDEX "PortalAccountEvent_user_id_job_id_idx" ON "PortalAccountEvent"("user_id", "job_id");

CREATE TABLE "ApplicationReport" (
  "id" TEXT NOT NULL PRIMARY KEY, "user_id" TEXT NOT NULL, "job_id" TEXT NOT NULL,
  "apply_task_id" TEXT, "report_key" TEXT NOT NULL, "version" INTEGER NOT NULL DEFAULT 1,
  "outcome" TEXT NOT NULL, "verified" BOOLEAN NOT NULL DEFAULT false,
  "report_hash" TEXT NOT NULL, "report" JSONB NOT NULL,
  "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "ApplicationReport_user_id_report_key_key" ON "ApplicationReport"("user_id", "report_key");
CREATE INDEX "ApplicationReport_user_id_job_id_created_at_idx" ON "ApplicationReport"("user_id", "job_id", "created_at");

CREATE TABLE "JobSourceConfig" (
  "id" TEXT NOT NULL PRIMARY KEY, "user_id" TEXT NOT NULL, "source" TEXT NOT NULL,
  "display_name" TEXT NOT NULL, "base_url" TEXT, "board_identifier" TEXT, "enabled" BOOLEAN NOT NULL DEFAULT true,
  "verified_origin" TEXT, "config_hash" TEXT NOT NULL, "last_health" TEXT NOT NULL DEFAULT 'UNKNOWN',
  "last_checked_at" DATETIME, "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" DATETIME NOT NULL
);
CREATE UNIQUE INDEX "JobSourceConfig_user_id_source_config_hash_key" ON "JobSourceConfig"("user_id", "source", "config_hash");
CREATE INDEX "JobSourceConfig_user_id_enabled_source_idx" ON "JobSourceConfig"("user_id", "enabled", "source");

-- Existing installs return to explicit review-first consent. Starting the app
-- never grants an irreversible right.
UPDATE "User"
SET "preferences_json" = json_set(
  CASE WHEN json_valid("preferences_json") THEN COALESCE("preferences_json", '{}') ELSE '{}' END,
  '$.autonomy_enabled', json('false'),
  '$.auto_apply', json('false'),
  '$.auto_submit', json('false'),
  '$.apply_account_auto_create', json('false'),
  '$.autonomy_mode', 'REVIEW_EACH',
  '$.submit_consent_version', '',
  '$.email_send_consent_version', '',
  '$.portal_account_consent_version', '',
  '$.terms_consent_version', ''
);

COMMIT;
