-- Bind irreversible grants to the exact job-ad snapshot and enforce tenant
-- ownership across the critical side-effect graph at the database boundary.

BEGIN IMMEDIATE;

ALTER TABLE "SideEffectGrant" ADD COLUMN "job_hash" TEXT;

CREATE TRIGGER "SubmissionIntent_tenant_insert_guard"
BEFORE INSERT ON "SubmissionIntent"
WHEN EXISTS (
  SELECT 1 FROM "Job" j
  WHERE j."id" = NEW."job_key" AND j."user_id" <> NEW."user_id"
)
BEGIN
  SELECT RAISE(ABORT, 'SubmissionIntent tenant mismatch');
END;

CREATE TRIGGER "SubmissionIntent_tenant_update_guard"
BEFORE UPDATE OF "user_id", "job_key" ON "SubmissionIntent"
WHEN EXISTS (
  SELECT 1 FROM "Job" j
  WHERE j."id" = NEW."job_key" AND j."user_id" <> NEW."user_id"
)
BEGIN
  SELECT RAISE(ABORT, 'SubmissionIntent tenant mismatch');
END;

CREATE TRIGGER "SubmitQuotaReservation_tenant_insert_guard"
BEFORE INSERT ON "SubmitQuotaReservation"
WHEN EXISTS (
  SELECT 1 FROM "SubmissionIntent" i
  WHERE i."id" = NEW."intent_id" AND i."user_id" <> NEW."user_id"
)
BEGIN
  SELECT RAISE(ABORT, 'SubmitQuotaReservation tenant mismatch');
END;

CREATE TRIGGER "SubmitQuotaReservation_tenant_update_guard"
BEFORE UPDATE OF "user_id", "intent_id" ON "SubmitQuotaReservation"
WHEN EXISTS (
  SELECT 1 FROM "SubmissionIntent" i
  WHERE i."id" = NEW."intent_id" AND i."user_id" <> NEW."user_id"
)
BEGIN
  SELECT RAISE(ABORT, 'SubmitQuotaReservation tenant mismatch');
END;

CREATE TRIGGER "SideEffectGrant_tenant_insert_guard"
BEFORE INSERT ON "SideEffectGrant"
WHEN
  (NEW."intent_id" IS NOT NULL AND EXISTS (
    SELECT 1 FROM "SubmissionIntent" i
    WHERE i."id" = NEW."intent_id" AND i."user_id" <> NEW."user_id"
  ))
  OR
  (NEW."quota_reservation_id" IS NOT NULL AND EXISTS (
    SELECT 1 FROM "SubmitQuotaReservation" q
    WHERE q."id" = NEW."quota_reservation_id"
      AND (q."user_id" <> NEW."user_id" OR q."intent_id" <> NEW."intent_id")
  ))
  OR
  EXISTS (
    SELECT 1 FROM "Job" j
    WHERE j."id" = NEW."job_key" AND j."user_id" <> NEW."user_id"
  )
BEGIN
  SELECT RAISE(ABORT, 'SideEffectGrant tenant mismatch');
END;

CREATE TRIGGER "SideEffectGrant_tenant_update_guard"
BEFORE UPDATE OF "user_id", "intent_id", "quota_reservation_id" ON "SideEffectGrant"
WHEN
  (NEW."intent_id" IS NOT NULL AND EXISTS (
    SELECT 1 FROM "SubmissionIntent" i
    WHERE i."id" = NEW."intent_id" AND i."user_id" <> NEW."user_id"
  ))
  OR
  (NEW."quota_reservation_id" IS NOT NULL AND EXISTS (
    SELECT 1 FROM "SubmitQuotaReservation" q
    WHERE q."id" = NEW."quota_reservation_id"
      AND (q."user_id" <> NEW."user_id" OR q."intent_id" <> NEW."intent_id")
  ))
  OR
  EXISTS (
    SELECT 1 FROM "Job" j
    WHERE j."id" = NEW."job_key" AND j."user_id" <> NEW."user_id"
  )
BEGIN
  SELECT RAISE(ABORT, 'SideEffectGrant tenant mismatch');
END;

CREATE TRIGGER "SubmissionEvidence_tenant_insert_guard"
BEFORE INSERT ON "SubmissionEvidence"
WHEN EXISTS (
  SELECT 1 FROM "SubmissionIntent" i
  WHERE i."id" = NEW."intent_id" AND i."user_id" <> NEW."user_id"
)
OR (
  NEW."grant_id" IS NOT NULL AND EXISTS (
    SELECT 1 FROM "SideEffectGrant" g
    WHERE g."id" = NEW."grant_id"
      AND (g."user_id" <> NEW."user_id" OR g."intent_id" <> NEW."intent_id")
  )
)
BEGIN
  SELECT RAISE(ABORT, 'SubmissionEvidence tenant mismatch');
END;

CREATE TRIGGER "SubmissionEvidence_tenant_update_guard"
BEFORE UPDATE OF "user_id", "intent_id", "grant_id" ON "SubmissionEvidence"
WHEN EXISTS (
  SELECT 1 FROM "SubmissionIntent" i
  WHERE i."id" = NEW."intent_id" AND i."user_id" <> NEW."user_id"
)
OR (
  NEW."grant_id" IS NOT NULL AND EXISTS (
    SELECT 1 FROM "SideEffectGrant" g
    WHERE g."id" = NEW."grant_id"
      AND (g."user_id" <> NEW."user_id" OR g."intent_id" <> NEW."intent_id")
  )
)
BEGIN
  SELECT RAISE(ABORT, 'SubmissionEvidence tenant mismatch');
END;

CREATE TRIGGER "ApplyTask_tenant_insert_guard"
BEFORE INSERT ON "ApplyTask"
WHEN EXISTS (
  SELECT 1 FROM "ApplyRun" r
  WHERE r."id" = NEW."apply_run_id" AND r."user_id" <> NEW."user_id"
)
OR EXISTS (
  SELECT 1 FROM "Job" j
  WHERE j."id" = NEW."job_id" AND j."user_id" <> NEW."user_id"
)
BEGIN
  SELECT RAISE(ABORT, 'ApplyTask tenant mismatch');
END;

CREATE TRIGGER "ApplyTask_tenant_update_guard"
BEFORE UPDATE OF "user_id", "apply_run_id", "job_id" ON "ApplyTask"
WHEN EXISTS (
  SELECT 1 FROM "ApplyRun" r
  WHERE r."id" = NEW."apply_run_id" AND r."user_id" <> NEW."user_id"
)
OR EXISTS (
  SELECT 1 FROM "Job" j
  WHERE j."id" = NEW."job_id" AND j."user_id" <> NEW."user_id"
)
BEGIN
  SELECT RAISE(ABORT, 'ApplyTask tenant mismatch');
END;

CREATE TRIGGER "ExternalAgentRun_tenant_insert_guard"
BEFORE INSERT ON "ExternalAgentRun"
WHEN (
  NEW."apply_task_id" IS NOT NULL AND EXISTS (
    SELECT 1 FROM "ApplyTask" t
    WHERE t."id" = NEW."apply_task_id" AND t."user_id" <> NEW."user_id"
  )
)
OR (
  NEW."budget_reservation_id" IS NOT NULL AND EXISTS (
    SELECT 1 FROM "BudgetReservation" b
    WHERE b."id" = NEW."budget_reservation_id" AND b."user_id" <> NEW."user_id"
  )
)
OR EXISTS (
  SELECT 1 FROM "Job" j
  WHERE j."id" = NEW."job_key" AND j."user_id" <> NEW."user_id"
)
BEGIN
  SELECT RAISE(ABORT, 'ExternalAgentRun tenant mismatch');
END;

CREATE TRIGGER "ExternalAgentRun_tenant_update_guard"
BEFORE UPDATE OF "user_id", "apply_task_id", "job_key", "budget_reservation_id" ON "ExternalAgentRun"
WHEN (
  NEW."apply_task_id" IS NOT NULL AND EXISTS (
    SELECT 1 FROM "ApplyTask" t
    WHERE t."id" = NEW."apply_task_id" AND t."user_id" <> NEW."user_id"
  )
)
OR (
  NEW."budget_reservation_id" IS NOT NULL AND EXISTS (
    SELECT 1 FROM "BudgetReservation" b
    WHERE b."id" = NEW."budget_reservation_id" AND b."user_id" <> NEW."user_id"
  )
)
OR EXISTS (
  SELECT 1 FROM "Job" j
  WHERE j."id" = NEW."job_key" AND j."user_id" <> NEW."user_id"
)
BEGIN
  SELECT RAISE(ABORT, 'ExternalAgentRun tenant mismatch');
END;

COMMIT;
