-- Reconcile the beta Google/session schema into the checksummed migration
-- ledger. The add-column directives are expanded idempotently by
-- apply-sqlite-migrations.mjs because early beta databases may already contain
-- these columns from an intentional one-time `prisma db push`.
-- nexus:add-column User google_sub TEXT
-- nexus:add-column User google_email TEXT
-- nexus:add-column User google_name TEXT
-- nexus:add-column User google_picture TEXT

BEGIN IMMEDIATE;

CREATE UNIQUE INDEX IF NOT EXISTS "User_google_sub_key" ON "User"("google_sub");

CREATE TABLE IF NOT EXISTS "ExternalIdentity" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "user_id" TEXT NOT NULL,
  "provider" TEXT NOT NULL DEFAULT 'google',
  "sub" TEXT NOT NULL,
  "email" TEXT NOT NULL,
  "name" TEXT,
  "picture" TEXT,
  "id_token" TEXT,
  "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "last_login_at" DATETIME,
  "updated_at" DATETIME NOT NULL,
  CONSTRAINT "ExternalIdentity_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "ExternalIdentity_provider_sub_key" ON "ExternalIdentity"("provider", "sub");
CREATE INDEX IF NOT EXISTS "ExternalIdentity_user_id_idx" ON "ExternalIdentity"("user_id");

CREATE TABLE IF NOT EXISTS "UserSession" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "user_id" TEXT NOT NULL,
  "session_token" TEXT NOT NULL,
  "identity_id" TEXT,
  "expires_at" DATETIME NOT NULL,
  "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "last_active_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "UserSession_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "UserSession_session_token_key" ON "UserSession"("session_token");
CREATE INDEX IF NOT EXISTS "UserSession_user_id_idx" ON "UserSession"("user_id");
CREATE INDEX IF NOT EXISTS "UserSession_expires_at_idx" ON "UserSession"("expires_at");

CREATE TABLE IF NOT EXISTS "OAuthTransaction" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "user_id" TEXT,
  "provider" TEXT NOT NULL DEFAULT 'google',
  "state" TEXT NOT NULL,
  "code_verifier" TEXT,
  "nonce" TEXT,
  "redirect_uri" TEXT NOT NULL,
  "scope" TEXT NOT NULL,
  "purpose" TEXT NOT NULL DEFAULT 'IDENTITY',
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "expires_at" DATETIME NOT NULL,
  "completed_at" DATETIME,
  "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS "OAuthTransaction_state_key" ON "OAuthTransaction"("state");
CREATE INDEX IF NOT EXISTS "OAuthTransaction_state_idx" ON "OAuthTransaction"("state");
CREATE INDEX IF NOT EXISTS "OAuthTransaction_expires_at_idx" ON "OAuthTransaction"("expires_at");

CREATE TABLE IF NOT EXISTS "IntegrationConnection" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "user_id" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "provider" TEXT NOT NULL DEFAULT 'google',
  "external_sub" TEXT,
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "scopes" TEXT NOT NULL,
  "keychain_ref" TEXT,
  "metadata" JSONB,
  "last_health_check_at" DATETIME,
  "last_error" TEXT,
  "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" DATETIME NOT NULL,
  CONSTRAINT "IntegrationConnection_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "IntegrationConnection_user_id_kind_external_sub_key" ON "IntegrationConnection"("user_id", "kind", "external_sub");
CREATE INDEX IF NOT EXISTS "IntegrationConnection_user_id_kind_status_idx" ON "IntegrationConnection"("user_id", "kind", "status");

CREATE TABLE IF NOT EXISTS "TelegramBinding" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "user_id" TEXT NOT NULL,
  "pairing_code" TEXT NOT NULL,
  "chat_id" TEXT,
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "device_name" TEXT,
  "correlation_key" TEXT,
  "expires_at" DATETIME NOT NULL,
  "activated_at" DATETIME,
  "last_seen_at" DATETIME,
  "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" DATETIME NOT NULL,
  CONSTRAINT "TelegramBinding_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "TelegramBinding_pairing_code_key" ON "TelegramBinding"("pairing_code");
CREATE UNIQUE INDEX IF NOT EXISTS "TelegramBinding_chat_id_key" ON "TelegramBinding"("chat_id");
CREATE INDEX IF NOT EXISTS "TelegramBinding_user_id_status_idx" ON "TelegramBinding"("user_id", "status");
CREATE INDEX IF NOT EXISTS "TelegramBinding_pairing_code_idx" ON "TelegramBinding"("pairing_code");
CREATE INDEX IF NOT EXISTS "TelegramBinding_expires_at_idx" ON "TelegramBinding"("expires_at");

COMMIT;
