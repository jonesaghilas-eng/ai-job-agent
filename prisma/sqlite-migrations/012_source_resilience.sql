-- Durable, run-scoped source cursors plus a self-healing source circuit breaker.
ALTER TABLE "SourceRun" ADD COLUMN "health" TEXT NOT NULL DEFAULT 'HEALTHY';
ALTER TABLE "SourceRun" ADD COLUMN "error_code" TEXT;
ALTER TABLE "SourceRun" ADD COLUMN "retry_at" DATETIME;
ALTER TABLE "SourceRun" ADD COLUMN "query_key" TEXT;
ALTER TABLE "SourceRun" ADD COLUMN "cursor" TEXT;
ALTER TABLE "SourceRun" ADD COLUMN "next_cursor" TEXT;

CREATE TABLE "SourceCursorState" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "user_id" TEXT NOT NULL DEFAULT '',
  "source" TEXT NOT NULL,
  "scope_id" TEXT NOT NULL,
  "query_key" TEXT NOT NULL,
  "cursor" TEXT,
  "exhausted" BOOLEAN NOT NULL DEFAULT false,
  "last_success_at" DATETIME,
  "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX "SourceCursorState_user_source_scope_query_key"
ON "SourceCursorState"("user_id", "source", "scope_id", "query_key");

CREATE INDEX "SourceCursorState_user_source_exhausted_idx"
ON "SourceCursorState"("user_id", "source", "exhausted");

CREATE TABLE "SourceCircuitState" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "user_id" TEXT NOT NULL DEFAULT '',
  "source" TEXT NOT NULL,
  "state" TEXT NOT NULL DEFAULT 'CLOSED' CHECK ("state" IN ('CLOSED', 'OPEN', 'HALF_OPEN')),
  "consecutive_failures" INTEGER NOT NULL DEFAULT 0 CHECK ("consecutive_failures" >= 0),
  "retry_at" DATETIME,
  "probe_lease_until" DATETIME,
  "last_error_code" TEXT,
  "last_success_at" DATETIME,
  "last_failure_at" DATETIME,
  "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX "SourceCircuitState_user_source_key"
ON "SourceCircuitState"("user_id", "source");

CREATE INDEX "SourceCircuitState_state_retry_at_idx"
ON "SourceCircuitState"("state", "retry_at");

CREATE INDEX "SourceCircuitState_user_id_idx"
ON "SourceCircuitState"("user_id");
