-- Nexus v2 — profile graph + budget (Slice 2). Additive, idempotent.
-- Apply once:  psql "$DATABASE_URL" -f supabase/v2_profile_budget.sql
-- Mirrors the ProfileNode / RunCost models in prisma/schema.prisma.

-- Personal profile graph: one store, five node kinds (fact|preference|constraint|experience|answer).
CREATE TABLE IF NOT EXISTS "ProfileNode" (
  "id"         TEXT NOT NULL,
  "user_id"    TEXT NOT NULL,
  "kind"       TEXT NOT NULL,
  "key"        TEXT,
  "value"      JSONB NOT NULL,
  "relevance"  DOUBLE PRECISION NOT NULL DEFAULT 0,
  "source"     TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "ProfileNode_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "ProfileNode_user_id_kind_idx" ON "ProfileNode"("user_id", "kind");

-- Runtime cost accumulator: one row per real model call (the DAG node).
CREATE TABLE IF NOT EXISTS "RunCost" (
  "id"            TEXT NOT NULL,
  "run_id"        TEXT NOT NULL,
  "node"          TEXT NOT NULL,
  "model"         TEXT NOT NULL,
  "input_tokens"  INTEGER NOT NULL DEFAULT 0,
  "output_tokens" INTEGER NOT NULL DEFAULT 0,
  "usd"           DOUBLE PRECISION NOT NULL DEFAULT 0,
  "occurred_at"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "RunCost_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "RunCost_run_id_idx" ON "RunCost"("run_id");
CREATE INDEX IF NOT EXISTS "RunCost_occurred_at_idx" ON "RunCost"("occurred_at");
