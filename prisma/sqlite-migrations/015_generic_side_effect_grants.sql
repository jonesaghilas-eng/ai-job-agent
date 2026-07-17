-- Generalize the irreversible-action capability boundary.
--
-- FINAL_SUBMIT keeps its quota/intent binding. Prepare-side effects use the
-- same 45 second, one-use, snapshot-bound grant table but never occupy a submit
-- quota slot. Only token hashes are persisted.

PRAGMA foreign_keys = OFF;
BEGIN IMMEDIATE;

CREATE TABLE "SideEffectGrant_v2" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "user_id" TEXT NOT NULL,
    "intent_id" TEXT,
    "quota_reservation_id" TEXT,
    "effect_key" TEXT NOT NULL,
    "target_ref" TEXT,
    "target_hash" TEXT NOT NULL,
    "consent_version" TEXT NOT NULL,
    "token_hash" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'ISSUED',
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
    "consumed_at" DATETIME,
    "completed_at" DATETIME,
    CONSTRAINT "SideEffectGrant_v2_intent_id_fkey"
      FOREIGN KEY ("intent_id") REFERENCES "SubmissionIntent" ("id")
      ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "SideEffectGrant_v2_quota_reservation_id_fkey"
      FOREIGN KEY ("quota_reservation_id") REFERENCES "SubmitQuotaReservation" ("id")
      ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "SideEffectGrant_v2_user_id_nonempty" CHECK (length("user_id") > 0),
    CONSTRAINT "SideEffectGrant_v2_kind_valid"
      CHECK ("kind" IN ('CV_UPLOAD', 'PORTAL_ACCOUNT_CREATE', 'TERMS_ACCEPT', 'FINAL_SUBMIT', 'EMAIL_SEND')),
    CONSTRAINT "SideEffectGrant_v2_status_valid"
      CHECK ("status" IN ('ISSUED', 'CONSUMED', 'COMPLETED', 'VERIFIED', 'POSSIBLY_COMMITTED', 'REVOKED')),
    CONSTRAINT "SideEffectGrant_v2_final_submit_binding" CHECK (
      ("kind" = 'FINAL_SUBMIT' AND "intent_id" IS NOT NULL AND "quota_reservation_id" IS NOT NULL)
      OR
      ("kind" <> 'FINAL_SUBMIT' AND "intent_id" IS NULL AND "quota_reservation_id" IS NULL)
    ),
    CONSTRAINT "SideEffectGrant_v2_consumption_valid" CHECK (
      ("status" = 'ISSUED' AND "consumed_at" IS NULL)
      OR
      ("status" <> 'ISSUED' AND "consumed_at" IS NOT NULL)
    ),
    CONSTRAINT "SideEffectGrant_v2_ttl_bounded" CHECK ("ttl_ms" > 0 AND "ttl_ms" <= 45000),
    CONSTRAINT "SideEffectGrant_v2_expiry_matches_ttl" CHECK (
      "expires_at" > "issued_at"
      AND ((julianday("expires_at") - julianday("issued_at")) * 86400000.0) <= ("ttl_ms" + 1)
    ),
    CONSTRAINT "SideEffectGrant_v2_consumed_during_ttl" CHECK (
      "consumed_at" IS NULL
      OR ("consumed_at" >= "issued_at" AND "consumed_at" <= "expires_at")
    ),
    CONSTRAINT "SideEffectGrant_v2_token_hash_sha256" CHECK (length("token_hash") = 64),
    CONSTRAINT "SideEffectGrant_v2_target_hash_sha256" CHECK (length("target_hash") = 64),
    CONSTRAINT "SideEffectGrant_v2_policy_hash_sha256" CHECK (length("policy_hash") = 64),
    CONSTRAINT "SideEffectGrant_v2_snapshot_hash_sha256" CHECK (length("snapshot_hash") = 64),
    CONSTRAINT "SideEffectGrant_v2_consent_version_nonempty" CHECK (length("consent_version") > 0),
    CONSTRAINT "SideEffectGrant_v2_effect_key_nonempty" CHECK (length("effect_key") > 0),
    CONSTRAINT "SideEffectGrant_v2_origin_nonempty" CHECK (length("origin") > 0)
);

INSERT INTO "SideEffectGrant_v2" (
    "id", "user_id", "intent_id", "quota_reservation_id", "effect_key",
    "target_ref", "target_hash", "consent_version", "token_hash", "kind",
    "status", "job_key", "task_id", "attempt", "worker_id",
    "lease_snapshot", "fence_snapshot", "cancel_epoch", "policy_hash",
    "fact_hash", "document_hash", "origin", "snapshot_hash", "ttl_ms",
    "issued_at", "expires_at", "consumed_at", "completed_at"
)
SELECT
    "id", "user_id", "intent_id", "quota_reservation_id",
    'FINAL_SUBMIT:' || "id",
    "origin",
    COALESCE("document_hash", "snapshot_hash"),
    'nexus-autonomy-v1',
    "token_hash", "kind", "status", "job_key", "task_id", "attempt", "worker_id",
    "lease_snapshot", "fence_snapshot", "cancel_epoch", "policy_hash",
    "fact_hash", "document_hash", "origin", "snapshot_hash", "ttl_ms",
    "issued_at", "expires_at", "consumed_at", "completed_at"
FROM "SideEffectGrant";

DROP TABLE "SideEffectGrant";
ALTER TABLE "SideEffectGrant_v2" RENAME TO "SideEffectGrant";

CREATE UNIQUE INDEX "SideEffectGrant_quota_reservation_id_key"
ON "SideEffectGrant"("quota_reservation_id");

CREATE UNIQUE INDEX "SideEffectGrant_token_hash_key"
ON "SideEffectGrant"("token_hash");

CREATE UNIQUE INDEX "SideEffectGrant_effect_key_key"
ON "SideEffectGrant"("effect_key");

CREATE INDEX "SideEffectGrant_user_id_job_key_status_expires_at_idx"
ON "SideEffectGrant"("user_id", "job_key", "status", "expires_at");

CREATE INDEX "SideEffectGrant_intent_id_status_idx"
ON "SideEffectGrant"("intent_id", "status");

CREATE INDEX "SideEffectGrant_task_id_status_idx"
ON "SideEffectGrant"("task_id", "status");

CREATE INDEX "SideEffectGrant_user_id_kind_target_hash_status_idx"
ON "SideEffectGrant"("user_id", "kind", "target_hash", "status");

COMMIT;
PRAGMA foreign_keys = ON;
