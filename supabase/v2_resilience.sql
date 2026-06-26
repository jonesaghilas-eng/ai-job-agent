-- Nexus v2 — resilience (DLQ + source health). Additive, idempotent.
CREATE TABLE IF NOT EXISTS "DeadLetter" (
  "id"          TEXT NOT NULL,
  "task_type"   TEXT NOT NULL,
  "payload"     JSONB NOT NULL,
  "attempts"    INTEGER NOT NULL DEFAULT 0,
  "last_error"  TEXT,
  "created_at"  TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "resolved_at" TIMESTAMP(3),
  CONSTRAINT "DeadLetter_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "DeadLetter_created_at_idx" ON "DeadLetter"("created_at");
CREATE INDEX IF NOT EXISTS "DeadLetter_resolved_at_idx" ON "DeadLetter"("resolved_at");

CREATE TABLE IF NOT EXISTS "SourceRun" (
  "id"          TEXT NOT NULL,
  "source"      TEXT NOT NULL,
  "status"      TEXT NOT NULL,
  "fetched"     INTEGER NOT NULL DEFAULT 0,
  "error"       TEXT,
  "started_at"  TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "finished_at" TIMESTAMP(3),
  CONSTRAINT "SourceRun_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "SourceRun_source_started_at_idx" ON "SourceRun"("source", "started_at");

ALTER TABLE "DeadLetter" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "SourceRun" ENABLE ROW LEVEL SECURITY;
