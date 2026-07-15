ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "is_quarantined" boolean NOT NULL DEFAULT false;
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "quarantine_reason" text;
ALTER TABLE "AgentRun" ADD COLUMN IF NOT EXISTS "autopilot_run_id" text;
ALTER TABLE "ApplyRun" ADD COLUMN IF NOT EXISTS "autopilot_run_id" text;
ALTER TABLE "JobEvent" ADD COLUMN IF NOT EXISTS "run_id" text;
ALTER TABLE "JobEvent" ADD COLUMN IF NOT EXISTS "task_id" text;
ALTER TABLE "JobEvent" ADD COLUMN IF NOT EXISTS "sequence" integer;
ALTER TABLE "JobEvent" ADD COLUMN IF NOT EXISTS "event_code" text;
ALTER TABLE "JobEvent" ADD COLUMN IF NOT EXISTS "display_text" text;
ALTER TABLE "JobEvent" ADD COLUMN IF NOT EXISTS "diagnostics" jsonb;
ALTER TABLE "DeadLetter" ADD COLUMN IF NOT EXISTS "archived_at" timestamptz;
ALTER TABLE "DeadLetter" ADD COLUMN IF NOT EXISTS "archive_reason" text;

CREATE TABLE IF NOT EXISTS "AutopilotRun" (
  "id" text PRIMARY KEY, "user_id" text NOT NULL DEFAULT '', "status" text NOT NULL DEFAULT 'PLANNING',
  "goal" text NOT NULL, "instructions" text, "deadline_at" timestamptz, "selection_policy" jsonb,
  "daily_verified_limit" integer NOT NULL DEFAULT 20, "budget_usd" double precision NOT NULL DEFAULT 0.15,
  "vision_budget_usd" double precision NOT NULL DEFAULT 0.03, "spent_usd" double precision NOT NULL DEFAULT 0,
  "strategy_hash" text, "strategy_json" jsonb, "config_hash" text, "paused_reason" text,
  "started_at" timestamptz, "ended_at" timestamptz, "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS "EvaluationTask" (
  "id" text PRIMARY KEY, "user_id" text NOT NULL DEFAULT '', "autopilot_run_id" text NOT NULL REFERENCES "AutopilotRun"("id") ON DELETE CASCADE,
  "job_id" text NOT NULL REFERENCES "Job"("id") ON DELETE CASCADE, "kind" text NOT NULL DEFAULT 'SCORE_JOB',
  "status" text NOT NULL DEFAULT 'QUEUED', "phase" text, "attempt_count" integer NOT NULL DEFAULT 0,
  "max_attempts" integer NOT NULL DEFAULT 3, "next_attempt_at" timestamptz, "lease_until" timestamptz,
  "worker_id" text, "input_hash" text, "result" jsonb, "last_error" text,
  "created_at" timestamptz NOT NULL DEFAULT now(), "updated_at" timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS "CandidateFact" (
  "id" text PRIMARY KEY, "user_id" text NOT NULL, "key" text NOT NULL, "value" jsonb NOT NULL, "aliases" jsonb,
  "source" text NOT NULL, "verified" boolean NOT NULL DEFAULT false, "confidence" double precision NOT NULL DEFAULT 0.5,
  "sensitivity" text NOT NULL DEFAULT 'NORMAL', "created_at" timestamptz NOT NULL DEFAULT now(), "updated_at" timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS "CandidateAnswer" (
  "id" text PRIMARY KEY, "user_id" text NOT NULL, "key" text NOT NULL, "canonical_question" text NOT NULL,
  "answer" jsonb NOT NULL, "aliases" jsonb, "source" text NOT NULL, "verified" boolean NOT NULL DEFAULT false,
  "confidence" double precision NOT NULL DEFAULT 0.5, "sensitivity" text NOT NULL DEFAULT 'NORMAL',
  "use_count" integer NOT NULL DEFAULT 0, "last_used_at" timestamptz, "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS "ServiceHeartbeat" (
  "id" text PRIMARY KEY, "user_id" text NOT NULL, "service" text NOT NULL, "instance_id" text NOT NULL,
  "status" text NOT NULL DEFAULT 'STARTING', "build_sha" text, "config_hash" text, "active_lease_id" text,
  "last_tick_at" timestamptz NOT NULL DEFAULT now(), "last_success_at" timestamptz, "last_error" text, "details" jsonb,
  "created_at" timestamptz NOT NULL DEFAULT now(), "updated_at" timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS "BudgetReservation" (
  "id" text PRIMARY KEY, "user_id" text NOT NULL, "run_id" text NOT NULL, "idempotency_key" text NOT NULL UNIQUE,
  "node" text NOT NULL, "model" text NOT NULL, "max_usd" double precision NOT NULL, "actual_usd" double precision,
  "status" text NOT NULL DEFAULT 'RESERVED', "input_tokens" integer NOT NULL DEFAULT 0, "output_tokens" integer NOT NULL DEFAULT 0,
  "expires_at" timestamptz NOT NULL, "reconciled_at" timestamptz, "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS "BrowserLease" (
  "id" text PRIMARY KEY, "user_id" text NOT NULL, "profile_key" text NOT NULL, "owner_task_id" text NOT NULL,
  "engine" text NOT NULL DEFAULT 'STAGEHAND', "status" text NOT NULL DEFAULT 'ACTIVE', "cdp_url" text,
  "session_metadata" jsonb, "lease_until" timestamptz NOT NULL, "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS "PortalCredential" (
  "id" text PRIMARY KEY, "user_id" text NOT NULL, "domain" text NOT NULL, "account_email" text NOT NULL,
  "keychain_service" text NOT NULL, "keychain_account" text NOT NULL, "status" text NOT NULL DEFAULT 'UNKNOWN',
  "last_verified_at" timestamptz, "created_at" timestamptz NOT NULL DEFAULT now(), "updated_at" timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS "TelegramUpdate" (
  "id" text PRIMARY KEY, "user_id" text NOT NULL, "update_id" text NOT NULL, "payload_hash" text NOT NULL,
  "status" text NOT NULL DEFAULT 'RECEIVED', "received_at" timestamptz NOT NULL DEFAULT now(), "processed_at" timestamptz, "last_error" text
);
CREATE TABLE IF NOT EXISTS "DevicePairing" (
  "id" text PRIMARY KEY, "user_id" text NOT NULL, "token_hash" text NOT NULL UNIQUE, "device_name" text,
  "status" text NOT NULL DEFAULT 'PENDING', "expires_at" timestamptz NOT NULL, "last_seen_at" timestamptz,
  "created_at" timestamptz NOT NULL DEFAULT now(), "revoked_at" timestamptz
);

CREATE INDEX IF NOT EXISTS "AgentRun_autopilot_run_id_idx" ON "AgentRun"("autopilot_run_id");
CREATE INDEX IF NOT EXISTS "ApplyRun_autopilot_run_id_idx" ON "ApplyRun"("autopilot_run_id");
CREATE INDEX IF NOT EXISTS "JobEvent_run_id_sequence_idx" ON "JobEvent"("run_id", "sequence");
CREATE INDEX IF NOT EXISTS "JobEvent_task_id_occurred_at_idx" ON "JobEvent"("task_id", "occurred_at");
CREATE INDEX IF NOT EXISTS "AutopilotRun_user_id_status_created_at_idx" ON "AutopilotRun"("user_id", "status", "created_at");
CREATE UNIQUE INDEX IF NOT EXISTS "EvaluationTask_autopilot_run_id_job_id_kind_key" ON "EvaluationTask"("autopilot_run_id", "job_id", "kind");
CREATE INDEX IF NOT EXISTS "EvaluationTask_user_id_status_next_attempt_at_idx" ON "EvaluationTask"("user_id", "status", "next_attempt_at");
CREATE UNIQUE INDEX IF NOT EXISTS "CandidateFact_user_id_key_key" ON "CandidateFact"("user_id", "key");
CREATE UNIQUE INDEX IF NOT EXISTS "CandidateAnswer_user_id_key_key" ON "CandidateAnswer"("user_id", "key");
CREATE UNIQUE INDEX IF NOT EXISTS "ServiceHeartbeat_user_id_service_instance_id_key" ON "ServiceHeartbeat"("user_id", "service", "instance_id");
CREATE UNIQUE INDEX IF NOT EXISTS "BrowserLease_user_id_profile_key_key" ON "BrowserLease"("user_id", "profile_key");
CREATE UNIQUE INDEX IF NOT EXISTS "PortalCredential_user_id_domain_account_email_key" ON "PortalCredential"("user_id", "domain", "account_email");
CREATE UNIQUE INDEX IF NOT EXISTS "TelegramUpdate_user_id_update_id_key" ON "TelegramUpdate"("user_id", "update_id");

UPDATE "User" SET "is_quarantined" = true, "quarantine_reason" = 'Automatiskt isolerad testtenant; data bevarad för audit'
WHERE lower(coalesce("email", '')) = 'test@example.com';
UPDATE "Job" SET "status" = 'RETRY_PENDING', "next_retry_at" = now(),
  "last_error" = 'Återställd från fastnad SCORING vid commercial-overhaul-migrering' WHERE "status" = 'SCORING';
UPDATE "DeadLetter" SET "archived_at" = now(), "archive_reason" = 'Historisk deadletter arkiverad; payload bevarad'
WHERE "resolved_at" IS NULL AND "archived_at" IS NULL;
