-- Commercial product spine: one durable AutopilotRun, leased evaluation work,
-- canonical profile memory, operational heartbeats and pre-call budgets.

ALTER TABLE "User" ADD COLUMN "is_quarantined" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "User" ADD COLUMN "quarantine_reason" TEXT;

ALTER TABLE "AgentRun" ADD COLUMN "autopilot_run_id" TEXT;
ALTER TABLE "ApplyRun" ADD COLUMN "autopilot_run_id" TEXT;

ALTER TABLE "JobEvent" ADD COLUMN "run_id" TEXT;
ALTER TABLE "JobEvent" ADD COLUMN "task_id" TEXT;
ALTER TABLE "JobEvent" ADD COLUMN "sequence" INTEGER;
ALTER TABLE "JobEvent" ADD COLUMN "event_code" TEXT;
ALTER TABLE "JobEvent" ADD COLUMN "display_text" TEXT;
ALTER TABLE "JobEvent" ADD COLUMN "diagnostics" JSONB;

ALTER TABLE "DeadLetter" ADD COLUMN "archived_at" DATETIME;
ALTER TABLE "DeadLetter" ADD COLUMN "archive_reason" TEXT;

CREATE TABLE "AutopilotRun" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "user_id" TEXT NOT NULL DEFAULT '',
  "status" TEXT NOT NULL DEFAULT 'PLANNING',
  "goal" TEXT NOT NULL,
  "instructions" TEXT,
  "deadline_at" DATETIME,
  "selection_policy" JSONB,
  "daily_verified_limit" INTEGER NOT NULL DEFAULT 20,
  "budget_usd" REAL NOT NULL DEFAULT 0.15,
  "vision_budget_usd" REAL NOT NULL DEFAULT 0.03,
  "spent_usd" REAL NOT NULL DEFAULT 0,
  "strategy_hash" TEXT,
  "strategy_json" JSONB,
  "config_hash" TEXT,
  "paused_reason" TEXT,
  "started_at" DATETIME,
  "ended_at" DATETIME,
  "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE "EvaluationTask" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "user_id" TEXT NOT NULL DEFAULT '',
  "autopilot_run_id" TEXT NOT NULL,
  "job_id" TEXT NOT NULL,
  "kind" TEXT NOT NULL DEFAULT 'SCORE_JOB',
  "status" TEXT NOT NULL DEFAULT 'QUEUED',
  "phase" TEXT,
  "attempt_count" INTEGER NOT NULL DEFAULT 0,
  "max_attempts" INTEGER NOT NULL DEFAULT 3,
  "next_attempt_at" DATETIME,
  "lease_until" DATETIME,
  "worker_id" TEXT,
  "input_hash" TEXT,
  "result" JSONB,
  "last_error" TEXT,
  "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "EvaluationTask_autopilot_run_id_fkey" FOREIGN KEY ("autopilot_run_id") REFERENCES "AutopilotRun" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "EvaluationTask_job_id_fkey" FOREIGN KEY ("job_id") REFERENCES "Job" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TABLE "CandidateFact" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "user_id" TEXT NOT NULL,
  "key" TEXT NOT NULL,
  "value" JSONB NOT NULL,
  "aliases" JSONB,
  "source" TEXT NOT NULL,
  "verified" BOOLEAN NOT NULL DEFAULT false,
  "confidence" REAL NOT NULL DEFAULT 0.5,
  "sensitivity" TEXT NOT NULL DEFAULT 'NORMAL',
  "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE "CandidateAnswer" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "user_id" TEXT NOT NULL,
  "key" TEXT NOT NULL,
  "canonical_question" TEXT NOT NULL,
  "answer" JSONB NOT NULL,
  "aliases" JSONB,
  "source" TEXT NOT NULL,
  "verified" BOOLEAN NOT NULL DEFAULT false,
  "confidence" REAL NOT NULL DEFAULT 0.5,
  "sensitivity" TEXT NOT NULL DEFAULT 'NORMAL',
  "use_count" INTEGER NOT NULL DEFAULT 0,
  "last_used_at" DATETIME,
  "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE "ServiceHeartbeat" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "user_id" TEXT NOT NULL,
  "service" TEXT NOT NULL,
  "instance_id" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'STARTING',
  "build_sha" TEXT,
  "config_hash" TEXT,
  "active_lease_id" TEXT,
  "last_tick_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "last_success_at" DATETIME,
  "last_error" TEXT,
  "details" JSONB,
  "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE "BudgetReservation" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "user_id" TEXT NOT NULL,
  "run_id" TEXT NOT NULL,
  "idempotency_key" TEXT NOT NULL,
  "node" TEXT NOT NULL,
  "model" TEXT NOT NULL,
  "max_usd" REAL NOT NULL,
  "actual_usd" REAL,
  "status" TEXT NOT NULL DEFAULT 'RESERVED',
  "input_tokens" INTEGER NOT NULL DEFAULT 0,
  "output_tokens" INTEGER NOT NULL DEFAULT 0,
  "expires_at" DATETIME NOT NULL,
  "reconciled_at" DATETIME,
  "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE "BrowserLease" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "user_id" TEXT NOT NULL,
  "profile_key" TEXT NOT NULL,
  "owner_task_id" TEXT NOT NULL,
  "engine" TEXT NOT NULL DEFAULT 'STAGEHAND',
  "status" TEXT NOT NULL DEFAULT 'ACTIVE',
  "cdp_url" TEXT,
  "session_metadata" JSONB,
  "lease_until" DATETIME NOT NULL,
  "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE "PortalCredential" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "user_id" TEXT NOT NULL,
  "domain" TEXT NOT NULL,
  "account_email" TEXT NOT NULL,
  "keychain_service" TEXT NOT NULL,
  "keychain_account" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'UNKNOWN',
  "last_verified_at" DATETIME,
  "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE "TelegramUpdate" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "user_id" TEXT NOT NULL,
  "update_id" TEXT NOT NULL,
  "payload_hash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'RECEIVED',
  "received_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "processed_at" DATETIME,
  "last_error" TEXT
);

CREATE TABLE "DevicePairing" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "user_id" TEXT NOT NULL,
  "token_hash" TEXT NOT NULL,
  "device_name" TEXT,
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "expires_at" DATETIME NOT NULL,
  "last_seen_at" DATETIME,
  "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "revoked_at" DATETIME
);

CREATE INDEX "AgentRun_autopilot_run_id_idx" ON "AgentRun"("autopilot_run_id");
CREATE INDEX "ApplyRun_autopilot_run_id_idx" ON "ApplyRun"("autopilot_run_id");
CREATE INDEX "JobEvent_run_id_sequence_idx" ON "JobEvent"("run_id", "sequence");
CREATE INDEX "JobEvent_task_id_occurred_at_idx" ON "JobEvent"("task_id", "occurred_at");
CREATE INDEX "AutopilotRun_user_id_status_created_at_idx" ON "AutopilotRun"("user_id", "status", "created_at");
CREATE INDEX "AutopilotRun_deadline_at_idx" ON "AutopilotRun"("deadline_at");
CREATE UNIQUE INDEX "EvaluationTask_autopilot_run_id_job_id_kind_key" ON "EvaluationTask"("autopilot_run_id", "job_id", "kind");
CREATE INDEX "EvaluationTask_user_id_status_next_attempt_at_idx" ON "EvaluationTask"("user_id", "status", "next_attempt_at");
CREATE INDEX "EvaluationTask_lease_until_idx" ON "EvaluationTask"("lease_until");
CREATE INDEX "EvaluationTask_job_id_idx" ON "EvaluationTask"("job_id");
CREATE UNIQUE INDEX "CandidateFact_user_id_key_key" ON "CandidateFact"("user_id", "key");
CREATE INDEX "CandidateFact_user_id_verified_idx" ON "CandidateFact"("user_id", "verified");
CREATE UNIQUE INDEX "CandidateAnswer_user_id_key_key" ON "CandidateAnswer"("user_id", "key");
CREATE INDEX "CandidateAnswer_user_id_verified_idx" ON "CandidateAnswer"("user_id", "verified");
CREATE UNIQUE INDEX "ServiceHeartbeat_user_id_service_instance_id_key" ON "ServiceHeartbeat"("user_id", "service", "instance_id");
CREATE INDEX "ServiceHeartbeat_user_id_service_last_tick_at_idx" ON "ServiceHeartbeat"("user_id", "service", "last_tick_at");
CREATE UNIQUE INDEX "BudgetReservation_idempotency_key_key" ON "BudgetReservation"("idempotency_key");
CREATE INDEX "BudgetReservation_user_id_status_expires_at_idx" ON "BudgetReservation"("user_id", "status", "expires_at");
CREATE INDEX "BudgetReservation_run_id_idx" ON "BudgetReservation"("run_id");
CREATE UNIQUE INDEX "BrowserLease_user_id_profile_key_key" ON "BrowserLease"("user_id", "profile_key");
CREATE INDEX "BrowserLease_status_lease_until_idx" ON "BrowserLease"("status", "lease_until");
CREATE UNIQUE INDEX "PortalCredential_user_id_domain_account_email_key" ON "PortalCredential"("user_id", "domain", "account_email");
CREATE INDEX "PortalCredential_user_id_status_idx" ON "PortalCredential"("user_id", "status");
CREATE UNIQUE INDEX "TelegramUpdate_user_id_update_id_key" ON "TelegramUpdate"("user_id", "update_id");
CREATE INDEX "TelegramUpdate_user_id_status_received_at_idx" ON "TelegramUpdate"("user_id", "status", "received_at");
CREATE UNIQUE INDEX "DevicePairing_token_hash_key" ON "DevicePairing"("token_hash");
CREATE INDEX "DevicePairing_user_id_status_idx" ON "DevicePairing"("user_id", "status");

-- Preserve old runs as completed compatibility records instead of deleting them.
INSERT OR IGNORE INTO "AutopilotRun" (
  "id", "user_id", "status", "goal", "instructions", "deadline_at",
  "daily_verified_limit", "budget_usd", "vision_budget_usd", "spent_usd",
  "started_at", "ended_at", "created_at", "updated_at"
)
SELECT
  'legacy-search-' || "id", "user_id",
  CASE WHEN "status" = 'RUNNING' THEN 'PAUSED'
       WHEN "status" = 'FAILED' THEN 'FAILED_SYSTEM' ELSE 'COMPLETED' END,
  'Migrerad historisk jobbsökning', "instructions", "ended_at",
  20, 0.15, 0.03, 0, "started_at", "ended_at", "started_at", COALESCE("ended_at", "started_at")
FROM "AgentRun";

UPDATE "AgentRun"
SET "autopilot_run_id" = 'legacy-search-' || "id"
WHERE "autopilot_run_id" IS NULL;

INSERT OR IGNORE INTO "AutopilotRun" (
  "id", "user_id", "status", "goal", "deadline_at",
  "daily_verified_limit", "budget_usd", "vision_budget_usd", "spent_usd",
  "started_at", "ended_at", "created_at", "updated_at"
)
SELECT
  'legacy-apply-' || "id", "user_id",
  CASE WHEN "status" = 'RUNNING' THEN 'PAUSED'
       WHEN "status" = 'FAILED' THEN 'FAILED_SYSTEM'
       WHEN "status" = 'PAUSED' THEN 'PAUSED' ELSE 'COMPLETED' END,
  'Migrerad historisk ansökningskörning', "ended_at",
  20, 0.15, 0.03, 0, "started_at", "ended_at", "started_at", COALESCE("ended_at", "started_at")
FROM "ApplyRun";

UPDATE "ApplyRun"
SET "autopilot_run_id" = 'legacy-apply-' || "id"
WHERE "autopilot_run_id" IS NULL;

INSERT OR IGNORE INTO "CandidateFact" (
  "id", "user_id", "key", "value", "source", "verified", "confidence",
  "sensitivity", "created_at", "updated_at"
)
SELECT
  lower(hex(randomblob(16))), "user_id", COALESCE("key", "id"), "value",
  COALESCE("source", 'legacy_profile_node'), true, 0.8, 'NORMAL', "created_at", "updated_at"
FROM "ProfileNode"
WHERE "kind" IN ('fact', 'constraint', 'preference') AND "key" IS NOT NULL;

INSERT OR IGNORE INTO "CandidateAnswer" (
  "id", "user_id", "key", "canonical_question", "answer", "source",
  "verified", "confidence", "sensitivity", "created_at", "updated_at"
)
SELECT
  lower(hex(randomblob(16))), "user_id", "key", "key", "value",
  COALESCE("source", 'legacy_profile_node'), true, 0.8, 'NORMAL', "created_at", "updated_at"
FROM "ProfileNode"
WHERE "kind" = 'answer' AND "key" IS NOT NULL;

UPDATE "User"
SET "is_quarantined" = true,
    "quarantine_reason" = 'Automatiskt isolerad testtenant; data bevarad för audit'
WHERE lower(COALESCE("email", '')) = 'test@example.com';

UPDATE "Job"
SET "status" = 'RETRY_PENDING',
    "next_retry_at" = CURRENT_TIMESTAMP,
    "last_error" = 'Återställd från fastnad SCORING vid commercial-overhaul-migrering'
WHERE "status" = 'SCORING';

UPDATE "DeadLetter"
SET "archived_at" = CURRENT_TIMESTAMP,
    "archive_reason" = 'Historisk deadletter arkiverad vid commercial-overhaul; payload bevarad'
WHERE "resolved_at" IS NULL AND "archived_at" IS NULL;
