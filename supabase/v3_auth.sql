-- Supabase Auth integration: identity columns on the app's User table.
-- Supabase manages auth.users itself; we map to our User row by email.
-- Additive & idempotent.
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "email" text;
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "image" text;
ALTER TABLE "User" ALTER COLUMN "name" SET DEFAULT '';
ALTER TABLE "User" ALTER COLUMN "cv_text" SET DEFAULT '';
CREATE UNIQUE INDEX IF NOT EXISTS "User_email_key" ON "User"("email");

-- Link the existing (owner) profile to its Google email so the CV/strategy
-- carry over on first sign-in instead of creating a fresh blank user.
UPDATE "User" SET "email" = 'jones.aghilas@gmail.com'
WHERE "email" IS NULL
  AND id = (SELECT id FROM "User" ORDER BY created_at ASC LIMIT 1);
