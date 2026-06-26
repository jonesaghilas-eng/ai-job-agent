-- Auth.js (NextAuth) tables + User identity columns. Additive & idempotent.

-- User: identity columns + defaults so the adapter can create a user with only
-- name/email/image (the app fields fall back to '').
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "email" text;
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "emailVerified" timestamp(3);
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "image" text;
ALTER TABLE "User" ALTER COLUMN "name" SET DEFAULT '';
ALTER TABLE "User" ALTER COLUMN "cv_text" SET DEFAULT '';
CREATE UNIQUE INDEX IF NOT EXISTS "User_email_key" ON "User"("email");

CREATE TABLE IF NOT EXISTS "Account" (
  "id"                 text PRIMARY KEY,
  "userId"             text NOT NULL,
  "type"               text NOT NULL,
  "provider"           text NOT NULL,
  "providerAccountId"  text NOT NULL,
  "refresh_token"      text,
  "access_token"       text,
  "expires_at"         integer,
  "token_type"         text,
  "scope"              text,
  "id_token"           text,
  "session_state"      text,
  CONSTRAINT "Account_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "Account_provider_providerAccountId_key" ON "Account"("provider","providerAccountId");
CREATE INDEX IF NOT EXISTS "Account_userId_idx" ON "Account"("userId");

CREATE TABLE IF NOT EXISTS "Session" (
  "id"            text PRIMARY KEY,
  "sessionToken"  text NOT NULL,
  "userId"        text NOT NULL,
  "expires"       timestamp(3) NOT NULL,
  CONSTRAINT "Session_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "Session_sessionToken_key" ON "Session"("sessionToken");
CREATE INDEX IF NOT EXISTS "Session_userId_idx" ON "Session"("userId");

CREATE TABLE IF NOT EXISTS "VerificationToken" (
  "identifier"  text NOT NULL,
  "token"       text NOT NULL,
  "expires"     timestamp(3) NOT NULL,
  PRIMARY KEY ("identifier","token")
);
