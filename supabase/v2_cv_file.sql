-- Store the candidate's original CV file so applications can attach the real
-- document ("skicka iväg just ditt cv"), not just the extracted text.
-- Additive + nullable: safe, non-destructive.
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "cv_filename" text;
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "cv_mime" text;
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "cv_file" text;
