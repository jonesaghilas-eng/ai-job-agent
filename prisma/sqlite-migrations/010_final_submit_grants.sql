-- P0 irreversible-side-effect boundary.
-- A browser submit must hold one consumed FINAL_SUBMIT grant, backed by a
-- durable Europe/Stockholm daily-quota reservation, before it can be verified.

BEGIN IMMEDIATE;

CREATE TABLE "SubmitQuotaReservation" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "user_id" TEXT NOT NULL,
    "intent_id" TEXT NOT NULL,
    "day_key" TEXT NOT NULL,
    "slot" INTEGER NOT NULL,
    "daily_cap" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'RESERVED',
    "reserved_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "committed_at" DATETIME,
    CONSTRAINT "SubmitQuotaReservation_intent_id_fkey"
      FOREIGN KEY ("intent_id") REFERENCES "SubmissionIntent" ("id")
      ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "SubmitQuotaReservation_user_id_nonempty" CHECK (length("user_id") > 0),
    CONSTRAINT "SubmitQuotaReservation_day_key_format" CHECK ("day_key" GLOB '????-??-??'),
    CONSTRAINT "SubmitQuotaReservation_daily_cap_positive" CHECK ("daily_cap" > 0),
    CONSTRAINT "SubmitQuotaReservation_slot_in_cap" CHECK ("slot" > 0 AND "slot" <= "daily_cap"),
    CONSTRAINT "SubmitQuotaReservation_status_valid"
      CHECK ("status" IN ('RESERVED', 'COMMITTED', 'POSSIBLY_COMMITTED'))
);

CREATE UNIQUE INDEX "SubmitQuotaReservation_user_id_intent_id_key"
ON "SubmitQuotaReservation"("user_id", "intent_id");

CREATE UNIQUE INDEX "SubmitQuotaReservation_user_id_day_key_slot_key"
ON "SubmitQuotaReservation"("user_id", "day_key", "slot");

CREATE INDEX "SubmitQuotaReservation_user_id_day_key_status_idx"
ON "SubmitQuotaReservation"("user_id", "day_key", "status");

CREATE INDEX "SubmitQuotaReservation_intent_id_status_idx"
ON "SubmitQuotaReservation"("intent_id", "status");

CREATE TABLE "SideEffectGrant" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "user_id" TEXT NOT NULL,
    "intent_id" TEXT NOT NULL,
    "quota_reservation_id" TEXT NOT NULL,
    "token_hash" TEXT NOT NULL,
    "kind" TEXT NOT NULL DEFAULT 'FINAL_SUBMIT',
    "status" TEXT NOT NULL DEFAULT 'CONSUMED',
    "job_key" TEXT NOT NULL,
    "task_id" TEXT,
    "attempt" INTEGER,
    "worker_id" TEXT,
    "lease_snapshot" TEXT,
    "fence_snapshot" TEXT,
    "cancel_epoch" INTEGER,
    "policy_hash" TEXT NOT NULL,
    "fact_hash" TEXT,
    "document_hash" TEXT,
    "origin" TEXT NOT NULL,
    "snapshot_hash" TEXT NOT NULL,
    "ttl_ms" INTEGER NOT NULL DEFAULT 45000,
    "issued_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" DATETIME NOT NULL,
    "consumed_at" DATETIME NOT NULL,
    "completed_at" DATETIME,
    CONSTRAINT "SideEffectGrant_intent_id_fkey"
      FOREIGN KEY ("intent_id") REFERENCES "SubmissionIntent" ("id")
      ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "SideEffectGrant_quota_reservation_id_fkey"
      FOREIGN KEY ("quota_reservation_id") REFERENCES "SubmitQuotaReservation" ("id")
      ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "SideEffectGrant_user_id_nonempty" CHECK (length("user_id") > 0),
    CONSTRAINT "SideEffectGrant_kind_final_submit" CHECK ("kind" = 'FINAL_SUBMIT'),
    CONSTRAINT "SideEffectGrant_status_valid"
      CHECK ("status" IN ('CONSUMED', 'VERIFIED', 'POSSIBLY_COMMITTED', 'REVOKED')),
    CONSTRAINT "SideEffectGrant_ttl_bounded" CHECK ("ttl_ms" > 0 AND "ttl_ms" <= 45000),
    CONSTRAINT "SideEffectGrant_expiry_matches_ttl" CHECK (
      "expires_at" > "issued_at"
      AND ((julianday("expires_at") - julianday("issued_at")) * 86400000.0) <= ("ttl_ms" + 1)
    ),
    CONSTRAINT "SideEffectGrant_consumed_during_ttl" CHECK (
      "consumed_at" >= "issued_at" AND "consumed_at" <= "expires_at"
    ),
    CONSTRAINT "SideEffectGrant_token_hash_sha256" CHECK (length("token_hash") = 64),
    CONSTRAINT "SideEffectGrant_origin_nonempty" CHECK (length("origin") > 0)
);

CREATE UNIQUE INDEX "SideEffectGrant_quota_reservation_id_key"
ON "SideEffectGrant"("quota_reservation_id");

CREATE UNIQUE INDEX "SideEffectGrant_token_hash_key"
ON "SideEffectGrant"("token_hash");

CREATE INDEX "SideEffectGrant_user_id_job_key_status_expires_at_idx"
ON "SideEffectGrant"("user_id", "job_key", "status", "expires_at");

CREATE INDEX "SideEffectGrant_intent_id_status_idx"
ON "SideEffectGrant"("intent_id", "status");

CREATE INDEX "SideEffectGrant_task_id_status_idx"
ON "SideEffectGrant"("task_id", "status");

ALTER TABLE "SubmissionEvidence" ADD COLUMN "grant_id" TEXT
  REFERENCES "SideEffectGrant" ("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "SubmissionEvidence" ADD COLUMN "source" TEXT NOT NULL DEFAULT 'UNKNOWN';
ALTER TABLE "SubmissionEvidence" ADD COLUMN "strength" TEXT NOT NULL DEFAULT 'WEAK';
ALTER TABLE "SubmissionEvidence" ADD COLUMN "correlation_key" TEXT;
ALTER TABLE "SubmissionEvidence" ADD COLUMN "evidence_hash" TEXT;
ALTER TABLE "SubmissionEvidence" ADD COLUMN "host_observed" BOOLEAN NOT NULL DEFAULT false;

-- Preserve legacy evidence without treating it as proof under the new policy.
-- Its row id makes the new uniqueness constraint safe while strength remains WEAK.
UPDATE "SubmissionEvidence"
SET "evidence_hash" = 'legacy:' || "id"
WHERE "evidence_hash" IS NULL OR "evidence_hash" = '';

CREATE INDEX "SubmissionEvidence_grant_id_strength_idx"
ON "SubmissionEvidence"("grant_id", "strength");

CREATE UNIQUE INDEX "SubmissionEvidence_user_id_intent_id_evidence_hash_key"
ON "SubmissionEvidence"("user_id", "intent_id", "evidence_hash");

COMMIT;
