BEGIN IMMEDIATE;

CREATE TABLE IF NOT EXISTS "ProfileSectionState" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "user_id" TEXT NOT NULL,
  "section" TEXT NOT NULL,
  "revision" INTEGER NOT NULL DEFAULT 1,
  "data" JSONB NOT NULL,
  "completed" BOOLEAN NOT NULL DEFAULT false,
  "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" DATETIME NOT NULL,
  CONSTRAINT "ProfileSectionState_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "ProfileSectionState_user_id_section_key" ON "ProfileSectionState"("user_id", "section");
CREATE INDEX IF NOT EXISTS "ProfileSectionState_user_id_completed_idx" ON "ProfileSectionState"("user_id", "completed");

COMMIT;
