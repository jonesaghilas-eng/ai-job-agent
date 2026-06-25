-- Nexus v2 — core spine (Slice 1). Additive, idempotent.
-- Apply once to the Supabase DB:  psql "$DATABASE_URL" -f supabase/v2_core_spine.sql
-- (or `npx prisma db push` once DATABASE_URL points at the session pooler).
-- Mirrors the JobEvent / Waitpoint / SubmissionIntent models in prisma/schema.prisma.

-- No-discard event log (system of record; domain rows are projections of this).
CREATE TABLE IF NOT EXISTS "JobEvent" (
  "id"          TEXT NOT NULL,
  "job_key"     TEXT NOT NULL,
  "type"        TEXT NOT NULL,
  "payload"     JSONB NOT NULL,
  "source"      TEXT,
  "occurred_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "JobEvent_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "JobEvent_job_key_occurred_at_idx" ON "JobEvent"("job_key", "occurred_at");
CREATE INDEX IF NOT EXISTS "JobEvent_type_occurred_at_idx" ON "JobEvent"("type", "occurred_at");

-- Human-in-the-loop pause point. Row is the source of truth; notifications subscribe.
CREATE TABLE IF NOT EXISTS "Waitpoint" (
  "id"          TEXT NOT NULL,
  "job_key"     TEXT NOT NULL,
  "kind"        TEXT NOT NULL,
  "prompt"      JSONB NOT NULL,
  "status"      TEXT NOT NULL DEFAULT 'OPEN',
  "resolution"  JSONB,
  "created_at"  TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "resolved_at" TIMESTAMP(3),
  "expires_at"  TIMESTAMP(3),
  CONSTRAINT "Waitpoint_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "Waitpoint_status_created_at_idx" ON "Waitpoint"("status", "created_at");
CREATE INDEX IF NOT EXISTS "Waitpoint_job_key_idx" ON "Waitpoint"("job_key");

-- External side-effect boundary. At-most-once in-system; verify-on-resume for the outside world.
CREATE TABLE IF NOT EXISTS "SubmissionIntent" (
  "id"              TEXT NOT NULL,
  "job_key"         TEXT NOT NULL,
  "idempotency_key" TEXT NOT NULL,
  "mode"            TEXT NOT NULL,
  "status"          TEXT NOT NULL DEFAULT 'PREPARED',
  "external_ref"    TEXT,
  "last_error"      TEXT,
  "created_at"      TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "in_flight_at"    TIMESTAMP(3),
  "verified_at"     TIMESTAMP(3),
  CONSTRAINT "SubmissionIntent_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "SubmissionIntent_idempotency_key_key" ON "SubmissionIntent"("idempotency_key");
CREATE INDEX IF NOT EXISTS "SubmissionIntent_job_key_idx" ON "SubmissionIntent"("job_key");
CREATE INDEX IF NOT EXISTS "SubmissionIntent_status_idx" ON "SubmissionIntent"("status");
