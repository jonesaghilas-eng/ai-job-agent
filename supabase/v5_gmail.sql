-- Gmail send-as-user: store the connected address + encrypted Google refresh token.
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "gmail_email" text;
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "gmail_refresh_token" text;
