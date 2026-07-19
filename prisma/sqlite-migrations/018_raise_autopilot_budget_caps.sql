-- Raise AutopilotRun product budget caps so the run budget can cover
-- scoring, strategy and drafting for a real batch of jobs.
PRAGMA foreign_keys=OFF;
BEGIN;

DROP TRIGGER IF EXISTS "AutopilotRun_product_caps_after_insert";
DROP TRIGGER IF EXISTS "AutopilotRun_product_caps_before_update";

-- Clamp existing rows to the new caps.
UPDATE "AutopilotRun"
SET
  "budget_usd" = min(0.05, max(0, "budget_usd")),
  "vision_budget_usd" = min(0.02, max(0, "vision_budget_usd"));

CREATE TRIGGER "AutopilotRun_product_caps_after_insert"
AFTER INSERT ON "AutopilotRun"
WHEN NEW."daily_verified_limit" > 3
  OR NEW."daily_verified_limit" < 0
  OR NEW."budget_usd" > 0.05
  OR NEW."budget_usd" < 0
  OR NEW."vision_budget_usd" > 0.02
  OR NEW."vision_budget_usd" < 0
BEGIN
  UPDATE "AutopilotRun"
  SET
    "daily_verified_limit" = min(3, max(0, NEW."daily_verified_limit")),
    "budget_usd" = min(0.05, max(0, NEW."budget_usd")),
    "vision_budget_usd" = min(0.02, max(0, NEW."vision_budget_usd"))
  WHERE "id" = NEW."id";
END;

CREATE TRIGGER "AutopilotRun_product_caps_before_update"
BEFORE UPDATE OF "daily_verified_limit", "budget_usd", "vision_budget_usd"
ON "AutopilotRun"
WHEN NEW."daily_verified_limit" > 3
  OR NEW."daily_verified_limit" < 0
  OR NEW."budget_usd" > 0.05
  OR NEW."budget_usd" < 0
  OR NEW."vision_budget_usd" > 0.02
  OR NEW."vision_budget_usd" < 0
BEGIN
  SELECT RAISE(ABORT, 'AutopilotRun exceeds Nexus product caps');
END;

COMMIT;
