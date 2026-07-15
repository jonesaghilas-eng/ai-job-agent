ALTER TABLE "Job" ADD COLUMN IF NOT EXISTS "source" TEXT;
ALTER TABLE "Job" ADD COLUMN IF NOT EXISTS "external_id" TEXT;
ALTER TABLE "Job" ADD COLUMN IF NOT EXISTS "canonical_url" TEXT;
ALTER TABLE "Job" ADD COLUMN IF NOT EXISTS "content_hash" TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS "Job_user_id_source_external_id_key" ON "Job"("user_id", "source", "external_id");
CREATE INDEX IF NOT EXISTS "Job_user_id_content_hash_idx" ON "Job"("user_id", "content_hash");
UPDATE "Job" SET "canonical_url" = "url" WHERE "canonical_url" IS NULL;
