-- P0 cancellation fencing and durable external-engine identity.
--
-- ApplyTask.cancel_epoch is incremented whenever user/policy authority changes.
-- Every browser side-effect grant and external engine run is bound to the exact
-- epoch so an already-running worker loses authority immediately.

BEGIN IMMEDIATE;

ALTER TABLE "ApplyTask"
  ADD COLUMN "cancel_epoch" INTEGER NOT NULL DEFAULT 0
  CHECK ("cancel_epoch" >= 0);

ALTER TABLE "AutopilotRun"
  ADD COLUMN "cancel_epoch" INTEGER NOT NULL DEFAULT 0
  CHECK ("cancel_epoch" >= 0);

UPDATE "AutopilotRun"
SET
  "daily_verified_limit" = min(3, max(0, "daily_verified_limit")),
  "budget_usd" = min(0.01, max(0, "budget_usd")),
  "vision_budget_usd" = min(0.005, max(0, "vision_budget_usd"));

-- The original table did not have an idempotent provider-attempt key, fencing,
-- version snapshots, or explicit uncertain states. Rebuild it in one
-- transaction while preserving every prior row as a unique legacy attempt.
ALTER TABLE "ExternalAgentRun" RENAME TO "ExternalAgentRun_legacy_014";

CREATE TABLE "ExternalAgentRun" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "user_id" TEXT NOT NULL,
    "apply_task_id" TEXT,
    "job_key" TEXT NOT NULL,
    "attempt_key" TEXT NOT NULL,
    "engine" TEXT NOT NULL DEFAULT 'playwright',
    "external_run_id" TEXT,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "worker_id" TEXT,
    "lease_snapshot" TEXT,
    "fence_snapshot" TEXT,
    "fence_generation" INTEGER,
    "cancel_epoch" INTEGER NOT NULL DEFAULT 0,
    "policy_hash" TEXT,
    "fact_hash" TEXT,
    "document_hash" TEXT,
    "release_id" TEXT,
    "config_hash" TEXT,
    "budget_reservation_id" TEXT,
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
    CONSTRAINT "ExternalAgentRun_budget_reservation_id_fkey"
      FOREIGN KEY ("budget_reservation_id") REFERENCES "BudgetReservation" ("id")
      ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "ExternalAgentRun_user_id_nonempty" CHECK (length("user_id") > 0),
    CONSTRAINT "ExternalAgentRun_attempt_key_nonempty" CHECK (length("attempt_key") > 0),
    CONSTRAINT "ExternalAgentRun_engine_valid"
      CHECK ("engine" IN ('playwright', 'stagehand', 'skyvern')),
    CONSTRAINT "ExternalAgentRun_status_valid"
      CHECK ("status" IN (
        'PENDING', 'STARTING', 'RUNNING', 'CREATE_UNCERTAIN',
        'UNKNOWN_EXTERNAL_STATE', 'COMPLETED', 'FAILED', 'CANCELLED'
      )),
    CONSTRAINT "ExternalAgentRun_cancel_epoch_valid" CHECK ("cancel_epoch" >= 0),
    CONSTRAINT "ExternalAgentRun_fence_generation_valid"
      CHECK ("fence_generation" IS NULL OR "fence_generation" >= 1),
    CONSTRAINT "ExternalAgentRun_budget_valid"
      CHECK ("budget_usd" >= 0 AND "budget_usd" <= 0.005 AND "cost_usd" >= 0)
);

INSERT INTO "ExternalAgentRun" (
  "id", "user_id", "apply_task_id", "job_key", "attempt_key", "engine",
  "external_run_id", "status", "budget_usd", "cost_usd", "deadline_at",
  "heartbeat_at", "cancel_requested", "result_json", "error", "created_at",
  "completed_at", "updated_at"
)
SELECT
  "id", "user_id", "apply_task_id", "job_key", 'legacy:' || "id",
  CASE WHEN "engine" IN ('playwright', 'stagehand', 'skyvern') THEN "engine" ELSE 'playwright' END,
  "external_run_id",
  CASE WHEN "status" IN ('PENDING', 'RUNNING', 'COMPLETED', 'FAILED', 'CANCELLED')
    THEN "status" ELSE 'UNKNOWN_EXTERNAL_STATE' END,
  min(0.005, max(0, "budget_usd")), max(0, "cost_usd"), "deadline_at",
  "heartbeat_at", "cancel_requested", "result_json", "error", "created_at",
  "completed_at", "updated_at"
FROM "ExternalAgentRun_legacy_014";

DROP TABLE "ExternalAgentRun_legacy_014";

CREATE UNIQUE INDEX "ExternalAgentRun_user_id_engine_attempt_key_key"
ON "ExternalAgentRun"("user_id", "engine", "attempt_key");

CREATE INDEX "ExternalAgentRun_user_id_status_idx"
ON "ExternalAgentRun"("user_id", "status");

CREATE INDEX "ExternalAgentRun_apply_task_id_status_idx"
ON "ExternalAgentRun"("apply_task_id", "status");

CREATE INDEX "ExternalAgentRun_job_key_status_idx"
ON "ExternalAgentRun"("job_key", "status");

CREATE INDEX "ExternalAgentRun_deadline_heartbeat_idx"
ON "ExternalAgentRun"("status", "deadline_at", "heartbeat_at");

-- Existing SQLite table defaults came from an older product tier. Persisted
-- rows are clamped after any insert and unsafe later updates are rejected.
CREATE TRIGGER "AutopilotRun_product_caps_after_insert"
AFTER INSERT ON "AutopilotRun"
WHEN NEW."daily_verified_limit" > 3
  OR NEW."daily_verified_limit" < 0
  OR NEW."budget_usd" > 0.01
  OR NEW."budget_usd" < 0
  OR NEW."vision_budget_usd" > 0.005
  OR NEW."vision_budget_usd" < 0
BEGIN
  UPDATE "AutopilotRun"
  SET
    "daily_verified_limit" = min(3, max(0, NEW."daily_verified_limit")),
    "budget_usd" = min(0.01, max(0, NEW."budget_usd")),
    "vision_budget_usd" = min(0.005, max(0, NEW."vision_budget_usd"))
  WHERE "id" = NEW."id";
END;

CREATE TRIGGER "AutopilotRun_product_caps_before_update"
BEFORE UPDATE OF "daily_verified_limit", "budget_usd", "vision_budget_usd"
ON "AutopilotRun"
WHEN NEW."daily_verified_limit" > 3
  OR NEW."daily_verified_limit" < 0
  OR NEW."budget_usd" > 0.01
  OR NEW."budget_usd" < 0
  OR NEW."vision_budget_usd" > 0.005
  OR NEW."vision_budget_usd" < 0
BEGIN
  SELECT RAISE(ABORT, 'AutopilotRun exceeds Nexus product caps');
END;

COMMIT;
