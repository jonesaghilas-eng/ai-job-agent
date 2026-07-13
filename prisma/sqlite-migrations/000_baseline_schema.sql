-- CreateTable
CREATE TABLE IF NOT EXISTS "_nexus_local_migrations" (
    "name" TEXT NOT NULL PRIMARY KEY,
    "applied_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
-- CreateTable
CREATE TABLE IF NOT EXISTS "User" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL DEFAULT '',
    "cv_text" TEXT NOT NULL DEFAULT '',
    "cv_filename" TEXT,
    "cv_mime" TEXT,
    "cv_file" TEXT,
    "preferences_json" TEXT,
    "profile_settings_json" TEXT,
    "profile_facts_json" TEXT,
    "profile_answers_json" TEXT,
    "portal_sessions_json" TEXT,
    "engine_stats_json" TEXT,
    "default_provider" TEXT,
    "default_model" TEXT,
    "premium_model" TEXT,
    "email" TEXT,
    "image" TEXT,
    "gmail_email" TEXT,
    "gmail_refresh_token" TEXT,
    "gmail_last_sweep_at" DATETIME,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" DATETIME NOT NULL
);
-- CreateTable
CREATE TABLE IF NOT EXISTS "ApiKey" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "user_id" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "label" TEXT,
    "ciphertext" TEXT NOT NULL,
    "masked" TEXT NOT NULL,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" DATETIME NOT NULL,
    CONSTRAINT "ApiKey_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
-- CreateTable
CREATE TABLE IF NOT EXISTS "AgentRun" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "user_id" TEXT NOT NULL DEFAULT '',
    "status" TEXT NOT NULL DEFAULT 'RUNNING',
    "cursor_state" TEXT,
    "time_budget_ms" INTEGER NOT NULL DEFAULT 50000,
    "started_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "ended_at" DATETIME,
    "jobs_fetched" INTEGER NOT NULL DEFAULT 0,
    "jobs_scored" INTEGER NOT NULL DEFAULT 0,
    "jobs_ranked" INTEGER NOT NULL DEFAULT 0,
    "instructions" TEXT,
    "letter_model" TEXT,
    "params_json" TEXT
);
-- CreateTable
CREATE TABLE IF NOT EXISTS "Job" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "user_id" TEXT NOT NULL DEFAULT '',
    "run_id" TEXT,
    "title" TEXT NOT NULL,
    "company" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "url" TEXT NOT NULL,
    "location" TEXT,
    "score" REAL,
    "strategy_json" TEXT,
    "apply_method" TEXT,
    "apply_target" TEXT,
    "status" TEXT NOT NULL DEFAULT 'NEW',
    "retry_count" INTEGER NOT NULL DEFAULT 0,
    "next_retry_at" DATETIME,
    "last_error" TEXT,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" DATETIME NOT NULL,
    CONSTRAINT "Job_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "AgentRun" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
-- CreateTable
CREATE TABLE IF NOT EXISTS "Application" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "user_id" TEXT NOT NULL DEFAULT '',
    "job_id" TEXT NOT NULL,
    "cover_letter" TEXT NOT NULL,
    "critique_json" TEXT,
    "status" TEXT NOT NULL DEFAULT 'DRAFTED',
    "timestamp" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" DATETIME NOT NULL,
    CONSTRAINT "Application_job_id_fkey" FOREIGN KEY ("job_id") REFERENCES "Job" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
-- CreateTable
CREATE TABLE IF NOT EXISTS "AiLog" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "user_id" TEXT NOT NULL DEFAULT '',
    "ai_call_id" TEXT NOT NULL,
    "run_id" TEXT NOT NULL,
    "job_id" TEXT,
    "action" TEXT NOT NULL,
    "prompt_version" TEXT NOT NULL,
    "model_version" TEXT NOT NULL,
    "prompt_snapshot" TEXT NOT NULL,
    "raw_response" TEXT NOT NULL,
    "latency_ms" INTEGER NOT NULL,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "AiLog_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "AgentRun" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "AiLog_job_id_fkey" FOREIGN KEY ("job_id") REFERENCES "Job" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
-- CreateTable
CREATE TABLE IF NOT EXISTS "JobEvent" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "user_id" TEXT NOT NULL DEFAULT '',
    "job_key" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "source" TEXT,
    "occurred_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
-- CreateTable
CREATE TABLE IF NOT EXISTS "DeliveryOutbox" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "user_id" TEXT NOT NULL DEFAULT '',
    "channel" TEXT NOT NULL,
    "dedupe_key" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "attempt_count" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_error" TEXT,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sent_at" DATETIME,
    "updated_at" DATETIME NOT NULL
);
-- CreateTable
CREATE TABLE IF NOT EXISTS "Waitpoint" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "user_id" TEXT NOT NULL DEFAULT '',
    "job_key" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "prompt" JSONB NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "resolution" JSONB,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolved_at" DATETIME,
    "expires_at" DATETIME
);
-- CreateTable
CREATE TABLE IF NOT EXISTS "SubmissionIntent" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "user_id" TEXT NOT NULL DEFAULT '',
    "job_key" TEXT NOT NULL,
    "idempotency_key" TEXT NOT NULL,
    "mode" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PREPARED',
    "external_ref" TEXT,
    "last_error" TEXT,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "in_flight_at" DATETIME,
    "verified_at" DATETIME
);
-- CreateTable
CREATE TABLE IF NOT EXISTS "SubmissionEvidence" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "user_id" TEXT NOT NULL DEFAULT '',
    "intent_id" TEXT NOT NULL,
    "evidence_type" TEXT NOT NULL,
    "reference" TEXT,
    "confidence" REAL NOT NULL DEFAULT 0.0,
    "raw_snapshot" TEXT,
    "collected_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "SubmissionEvidence_intent_id_fkey" FOREIGN KEY ("intent_id") REFERENCES "SubmissionIntent" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
-- CreateTable
CREATE TABLE IF NOT EXISTS "ApplyRun" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "user_id" TEXT NOT NULL DEFAULT '',
    "status" TEXT NOT NULL DEFAULT 'RUNNING',
    "mode" TEXT NOT NULL DEFAULT 'FULL_AUTOPILOT',
    "speed_profile" TEXT NOT NULL DEFAULT 'AGGRESSIVE_HUMAN',
    "total" INTEGER NOT NULL DEFAULT 0,
    "submitted_count" INTEGER NOT NULL DEFAULT 0,
    "unverified_count" INTEGER NOT NULL DEFAULT 0,
    "blocked_count" INTEGER NOT NULL DEFAULT 0,
    "failed_count" INTEGER NOT NULL DEFAULT 0,
    "settings_json" TEXT,
    "started_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "ended_at" DATETIME,
    "updated_at" DATETIME NOT NULL
);
-- CreateTable
CREATE TABLE IF NOT EXISTS "ApplyTask" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "user_id" TEXT NOT NULL DEFAULT '',
    "apply_run_id" TEXT NOT NULL,
    "job_id" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'QUEUED',
    "phase" TEXT,
    "provider" TEXT,
    "attempt_count" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" DATETIME,
    "lease_until" DATETIME,
    "worker_id" TEXT,
    "live_view_url" TEXT,
    "browser_session_id" TEXT,
    "stage_report" JSONB,
    "last_error" TEXT,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" DATETIME NOT NULL,
    CONSTRAINT "ApplyTask_apply_run_id_fkey" FOREIGN KEY ("apply_run_id") REFERENCES "ApplyRun" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
-- CreateTable
CREATE TABLE IF NOT EXISTS "ProfileNode" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "user_id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "key" TEXT,
    "value" JSONB NOT NULL,
    "relevance" REAL NOT NULL DEFAULT 0,
    "source" TEXT,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" DATETIME NOT NULL
);
-- CreateTable
CREATE TABLE IF NOT EXISTS "RunCost" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "user_id" TEXT NOT NULL DEFAULT '',
    "run_id" TEXT NOT NULL,
    "node" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "input_tokens" INTEGER NOT NULL DEFAULT 0,
    "output_tokens" INTEGER NOT NULL DEFAULT 0,
    "usd" REAL NOT NULL DEFAULT 0,
    "occurred_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
-- CreateTable
CREATE TABLE IF NOT EXISTS "DeadLetter" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "user_id" TEXT NOT NULL DEFAULT '',
    "task_type" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "last_error" TEXT,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolved_at" DATETIME
);
-- CreateTable
CREATE TABLE IF NOT EXISTS "SourceRun" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "user_id" TEXT NOT NULL DEFAULT '',
    "source" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "fetched" INTEGER NOT NULL DEFAULT 0,
    "error" TEXT,
    "started_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finished_at" DATETIME
);
-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "User_email_key" ON "User"("email");
-- CreateIndex
CREATE INDEX IF NOT EXISTS "ApiKey_user_id_idx" ON "ApiKey"("user_id");
-- CreateIndex
CREATE INDEX IF NOT EXISTS "AgentRun_user_id_idx" ON "AgentRun"("user_id");
-- CreateIndex
CREATE INDEX IF NOT EXISTS "Job_run_id_idx" ON "Job"("run_id");
-- CreateIndex
CREATE INDEX IF NOT EXISTS "Job_status_idx" ON "Job"("status");
-- CreateIndex
CREATE INDEX IF NOT EXISTS "Job_next_retry_at_idx" ON "Job"("next_retry_at");
-- CreateIndex
CREATE INDEX IF NOT EXISTS "Job_user_id_idx" ON "Job"("user_id");
-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "Job_user_id_url_key" ON "Job"("user_id", "url");
-- CreateIndex
CREATE INDEX IF NOT EXISTS "Application_job_id_idx" ON "Application"("job_id");
-- CreateIndex
CREATE INDEX IF NOT EXISTS "Application_user_id_idx" ON "Application"("user_id");
-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "AiLog_ai_call_id_key" ON "AiLog"("ai_call_id");
-- CreateIndex
CREATE INDEX IF NOT EXISTS "AiLog_run_id_idx" ON "AiLog"("run_id");
-- CreateIndex
CREATE INDEX IF NOT EXISTS "AiLog_job_id_idx" ON "AiLog"("job_id");
-- CreateIndex
CREATE INDEX IF NOT EXISTS "AiLog_user_id_idx" ON "AiLog"("user_id");
-- CreateIndex
CREATE INDEX IF NOT EXISTS "JobEvent_job_key_occurred_at_idx" ON "JobEvent"("job_key", "occurred_at");
-- CreateIndex
CREATE INDEX IF NOT EXISTS "JobEvent_type_occurred_at_idx" ON "JobEvent"("type", "occurred_at");
-- CreateIndex
CREATE INDEX IF NOT EXISTS "JobEvent_user_id_idx" ON "JobEvent"("user_id");
-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "DeliveryOutbox_dedupe_key_key" ON "DeliveryOutbox"("dedupe_key");
-- CreateIndex
CREATE INDEX IF NOT EXISTS "DeliveryOutbox_user_id_status_next_attempt_at_idx" ON "DeliveryOutbox"("user_id", "status", "next_attempt_at");
-- CreateIndex
CREATE INDEX IF NOT EXISTS "Waitpoint_status_created_at_idx" ON "Waitpoint"("status", "created_at");
-- CreateIndex
CREATE INDEX IF NOT EXISTS "Waitpoint_job_key_idx" ON "Waitpoint"("job_key");
-- CreateIndex
CREATE INDEX IF NOT EXISTS "Waitpoint_user_id_idx" ON "Waitpoint"("user_id");
-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "SubmissionIntent_idempotency_key_key" ON "SubmissionIntent"("idempotency_key");
-- CreateIndex
CREATE INDEX IF NOT EXISTS "SubmissionIntent_job_key_idx" ON "SubmissionIntent"("job_key");
-- CreateIndex
CREATE INDEX IF NOT EXISTS "SubmissionIntent_status_idx" ON "SubmissionIntent"("status");
-- CreateIndex
CREATE INDEX IF NOT EXISTS "SubmissionIntent_user_id_idx" ON "SubmissionIntent"("user_id");
-- CreateIndex
CREATE INDEX IF NOT EXISTS "SubmissionEvidence_intent_id_idx" ON "SubmissionEvidence"("intent_id");
-- CreateIndex
CREATE INDEX IF NOT EXISTS "SubmissionEvidence_user_id_idx" ON "SubmissionEvidence"("user_id");
-- CreateIndex
CREATE INDEX IF NOT EXISTS "ApplyRun_user_id_idx" ON "ApplyRun"("user_id");
-- CreateIndex
CREATE INDEX IF NOT EXISTS "ApplyRun_status_started_at_idx" ON "ApplyRun"("status", "started_at");
-- CreateIndex
CREATE INDEX IF NOT EXISTS "ApplyTask_user_id_status_idx" ON "ApplyTask"("user_id", "status");
-- CreateIndex
CREATE INDEX IF NOT EXISTS "ApplyTask_status_next_attempt_at_idx" ON "ApplyTask"("status", "next_attempt_at");
-- CreateIndex
CREATE INDEX IF NOT EXISTS "ApplyTask_job_id_idx" ON "ApplyTask"("job_id");
-- CreateIndex
CREATE INDEX IF NOT EXISTS "ApplyTask_apply_run_id_idx" ON "ApplyTask"("apply_run_id");
-- CreateIndex
CREATE INDEX IF NOT EXISTS "ProfileNode_user_id_kind_idx" ON "ProfileNode"("user_id", "kind");
-- CreateIndex
CREATE INDEX IF NOT EXISTS "RunCost_run_id_idx" ON "RunCost"("run_id");
-- CreateIndex
CREATE INDEX IF NOT EXISTS "RunCost_occurred_at_idx" ON "RunCost"("occurred_at");
-- CreateIndex
CREATE INDEX IF NOT EXISTS "RunCost_user_id_idx" ON "RunCost"("user_id");
-- CreateIndex
CREATE INDEX IF NOT EXISTS "DeadLetter_created_at_idx" ON "DeadLetter"("created_at");
-- CreateIndex
CREATE INDEX IF NOT EXISTS "DeadLetter_resolved_at_idx" ON "DeadLetter"("resolved_at");
-- CreateIndex
CREATE INDEX IF NOT EXISTS "DeadLetter_user_id_idx" ON "DeadLetter"("user_id");
-- CreateIndex
CREATE INDEX IF NOT EXISTS "SourceRun_source_started_at_idx" ON "SourceRun"("source", "started_at");
-- CreateIndex
CREATE INDEX IF NOT EXISTS "SourceRun_user_id_idx" ON "SourceRun"("user_id");
