-- Separate job discovery from application execution and restore the locked
-- product budget caps. Existing combined rows remain LEGACY and are never
-- silently reclassified.
BEGIN IMMEDIATE;

ALTER TABLE "AutopilotRun" ADD COLUMN "run_type" TEXT NOT NULL DEFAULT 'LEGACY';

DROP INDEX IF EXISTS "AutopilotRun_user_id_status_created_at_idx";
CREATE INDEX IF NOT EXISTS "AutopilotRun_user_id_run_type_status_created_at_idx"
  ON "AutopilotRun"("user_id", "run_type", "status", "created_at");

DROP TRIGGER IF EXISTS "AutopilotRun_product_caps_after_insert";
DROP TRIGGER IF EXISTS "AutopilotRun_product_caps_before_update";

UPDATE "AutopilotRun"
SET
  "daily_verified_limit" = min(3, max(0, "daily_verified_limit")),
  "budget_usd" = min(0.01, max(0, "budget_usd")),
  "vision_budget_usd" = min(0.005, max(0, "vision_budget_usd"));

CREATE TRIGGER "AutopilotRun_product_caps_after_insert"
AFTER INSERT ON "AutopilotRun"
WHEN NEW."daily_verified_limit" > 3
  OR NEW."daily_verified_limit" < 0
  OR NEW."budget_usd" > 0.01
  OR NEW."budget_usd" < 0
  OR NEW."vision_budget_usd" > 0.005
  OR NEW."vision_budget_usd" < 0
  OR NEW."run_type" NOT IN ('DISCOVERY', 'APPLICATION', 'LEGACY')
BEGIN
  UPDATE "AutopilotRun"
  SET
    "daily_verified_limit" = min(3, max(0, NEW."daily_verified_limit")),
    "budget_usd" = min(0.01, max(0, NEW."budget_usd")),
    "vision_budget_usd" = min(0.005, max(0, NEW."vision_budget_usd")),
    "run_type" = CASE
      WHEN NEW."run_type" IN ('DISCOVERY', 'APPLICATION', 'LEGACY') THEN NEW."run_type"
      ELSE 'LEGACY'
    END
  WHERE "id" = NEW."id";
END;

CREATE TRIGGER "AutopilotRun_product_caps_before_update"
BEFORE UPDATE OF "daily_verified_limit", "budget_usd", "vision_budget_usd", "run_type"
ON "AutopilotRun"
WHEN NEW."daily_verified_limit" > 3
  OR NEW."daily_verified_limit" < 0
  OR NEW."budget_usd" > 0.01
  OR NEW."budget_usd" < 0
  OR NEW."vision_budget_usd" > 0.005
  OR NEW."vision_budget_usd" < 0
  OR NEW."run_type" NOT IN ('DISCOVERY', 'APPLICATION', 'LEGACY')
BEGIN
  SELECT RAISE(ABORT, 'AutopilotRun exceeds Nexus product caps or has invalid type');
END;

COMMIT;
