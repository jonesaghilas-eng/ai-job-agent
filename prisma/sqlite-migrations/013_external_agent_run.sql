-- P0 durable external agent execution record.
-- Every Stagehand/Skyvern provider start creates an ExternalAgentRun row first,
-- with a heartbeat, deadline, budget and cancel flag, so the host can recover or
-- cancel the exact same call after a crash.

BEGIN IMMEDIATE;

CREATE TABLE "ExternalAgentRun" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "user_id" TEXT NOT NULL,
    "apply_task_id" TEXT,
    "job_key" TEXT NOT NULL,
    "engine" TEXT NOT NULL DEFAULT 'playwright',
    "external_run_id" TEXT,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "budget_usd" REAL NOT NULL DEFAULT 0,
    "cost_usd" REAL NOT NULL DEFAULT 0,
    "deadline_at" DATETIME,
    "heartbeat_at" DATETIME,
    "cancel_requested" BOOLEAN NOT NULL DEFAULT false,
    "result_json" TEXT,
    "error" TEXT,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completed_at" DATETIME,
    "updated_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ExternalAgentRun_apply_task_id_fkey"
      FOREIGN KEY ("apply_task_id") REFERENCES "ApplyTask" ("id")
      ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "ExternalAgentRun_user_id_nonempty" CHECK (length("user_id") > 0),
    CONSTRAINT "ExternalAgentRun_status_valid"
      CHECK ("status" IN ('PENDING', 'RUNNING', 'COMPLETED', 'FAILED', 'CANCELLED'))
);

CREATE INDEX "ExternalAgentRun_user_id_status_idx"
ON "ExternalAgentRun"("user_id", "status");

CREATE INDEX "ExternalAgentRun_apply_task_id_status_idx"
ON "ExternalAgentRun"("apply_task_id", "status");

CREATE INDEX "ExternalAgentRun_job_key_status_idx"
ON "ExternalAgentRun"("job_key", "status");

COMMIT;
