-- One durable human blocker per tenant/reason/scope/resource. Repeated worker
-- observations update the existing row instead of nagging the user.
BEGIN IMMEDIATE;

ALTER TABLE "Waitpoint" ADD COLUMN "reason_code" TEXT NOT NULL DEFAULT '';
ALTER TABLE "Waitpoint" ADD COLUMN "scope_type" TEXT NOT NULL DEFAULT 'JOB';
ALTER TABLE "Waitpoint" ADD COLUMN "scope_key" TEXT NOT NULL DEFAULT '';
ALTER TABLE "Waitpoint" ADD COLUMN "resource_hash" TEXT NOT NULL DEFAULT '';
ALTER TABLE "Waitpoint" ADD COLUMN "occurrence_count" INTEGER NOT NULL DEFAULT 1;

UPDATE "Waitpoint"
SET
  "reason_code" = "kind",
  "scope_key" = "job_key"
WHERE "reason_code" = '' OR "scope_key" = '';

UPDATE "Waitpoint"
SET "status" = 'EXPIRED'
WHERE "id" IN (
  SELECT "id" FROM (
    SELECT
      "id",
      ROW_NUMBER() OVER (
        PARTITION BY "user_id", "reason_code", "scope_type", "scope_key", "resource_hash"
        ORDER BY "created_at" DESC, "id" DESC
      ) AS "duplicate_rank"
    FROM "Waitpoint"
    WHERE "status" = 'OPEN'
  )
  WHERE "duplicate_rank" > 1
);

CREATE INDEX IF NOT EXISTS "Waitpoint_user_id_status_reason_code_scope_key_idx"
  ON "Waitpoint"("user_id", "status", "reason_code", "scope_key");

CREATE UNIQUE INDEX IF NOT EXISTS "Waitpoint_open_dedupe_key"
  ON "Waitpoint"("user_id", "reason_code", "scope_type", "scope_key", "resource_hash")
  WHERE "status" = 'OPEN';

COMMIT;
