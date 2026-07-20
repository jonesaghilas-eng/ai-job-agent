-- Make discovery scoring reproducible: every assessment is bound to an
-- immutable, data-reduced candidate profile snapshot and exact job content.
BEGIN IMMEDIATE;

CREATE TABLE "CandidateProfileSnapshot" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "user_id" TEXT NOT NULL,
  "version" INTEGER NOT NULL,
  "fact_hash" TEXT NOT NULL,
  "preference_hash" TEXT NOT NULL,
  "snapshot_hash" TEXT NOT NULL,
  "facts" JSONB NOT NULL,
  "preferences" JSONB NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'ACTIVE',
  "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "activated_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "superseded_at" DATETIME
);

CREATE UNIQUE INDEX "CandidateProfileSnapshot_user_id_version_key"
  ON "CandidateProfileSnapshot"("user_id", "version");
CREATE UNIQUE INDEX "CandidateProfileSnapshot_user_id_snapshot_hash_key"
  ON "CandidateProfileSnapshot"("user_id", "snapshot_hash");
CREATE INDEX "CandidateProfileSnapshot_user_id_status_created_at_idx"
  ON "CandidateProfileSnapshot"("user_id", "status", "created_at");

CREATE TABLE "JobAssessment" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "user_id" TEXT NOT NULL,
  "job_id" TEXT NOT NULL,
  "autopilot_run_id" TEXT NOT NULL,
  "profile_snapshot_id" TEXT NOT NULL,
  "job_content_hash" TEXT NOT NULL,
  "scorer_version" TEXT NOT NULL,
  "input_hash" TEXT NOT NULL,
  "assessment" JSONB NOT NULL,
  "score" REAL NOT NULL,
  "quality_score" REAL NOT NULL,
  "confidence" REAL NOT NULL,
  "legitimacy_risk" TEXT NOT NULL,
  "decision" TEXT NOT NULL DEFAULT 'SCORED',
  "invalidated_at" DATETIME,
  "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" DATETIME NOT NULL,
  CONSTRAINT "JobAssessment_job_id_fkey"
    FOREIGN KEY ("job_id") REFERENCES "Job" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "JobAssessment_autopilot_run_id_fkey"
    FOREIGN KEY ("autopilot_run_id") REFERENCES "AutopilotRun" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "JobAssessment_profile_snapshot_id_fkey"
    FOREIGN KEY ("profile_snapshot_id") REFERENCES "CandidateProfileSnapshot" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "JobAssessment_user_id_autopilot_run_id_job_id_input_hash_key"
  ON "JobAssessment"("user_id", "autopilot_run_id", "job_id", "input_hash");
CREATE INDEX "JobAssessment_user_id_autopilot_run_id_decision_idx"
  ON "JobAssessment"("user_id", "autopilot_run_id", "decision");
CREATE INDEX "JobAssessment_job_id_created_at_idx"
  ON "JobAssessment"("job_id", "created_at");

CREATE TABLE "ShortlistEntry" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "user_id" TEXT NOT NULL,
  "discovery_run_id" TEXT NOT NULL,
  "job_id" TEXT NOT NULL,
  "assessment_id" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'SHORTLISTED',
  "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" DATETIME NOT NULL,
  CONSTRAINT "ShortlistEntry_discovery_run_id_fkey"
    FOREIGN KEY ("discovery_run_id") REFERENCES "AutopilotRun" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "ShortlistEntry_job_id_fkey"
    FOREIGN KEY ("job_id") REFERENCES "Job" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "ShortlistEntry_assessment_id_fkey"
    FOREIGN KEY ("assessment_id") REFERENCES "JobAssessment" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "ShortlistEntry_user_id_discovery_run_id_job_id_key"
  ON "ShortlistEntry"("user_id", "discovery_run_id", "job_id");
CREATE INDEX "ShortlistEntry_user_id_status_created_at_idx"
  ON "ShortlistEntry"("user_id", "status", "created_at");

CREATE TRIGGER "CandidateProfileSnapshot_status_insert_guard"
BEFORE INSERT ON "CandidateProfileSnapshot"
WHEN NEW."status" NOT IN ('ACTIVE', 'SUPERSEDED')
BEGIN
  SELECT RAISE(ABORT, 'invalid candidate profile snapshot status');
END;

CREATE TRIGGER "CandidateProfileSnapshot_status_update_guard"
BEFORE UPDATE OF "status" ON "CandidateProfileSnapshot"
WHEN NEW."status" NOT IN ('ACTIVE', 'SUPERSEDED')
BEGIN
  SELECT RAISE(ABORT, 'invalid candidate profile snapshot status');
END;

CREATE UNIQUE INDEX "CandidateProfileSnapshot_one_active_per_user"
  ON "CandidateProfileSnapshot"("user_id")
  WHERE "status" = 'ACTIVE';

CREATE TRIGGER "JobAssessment_tenant_insert_guard"
BEFORE INSERT ON "JobAssessment"
WHEN EXISTS (
  SELECT 1 FROM "Job" j
  WHERE j."id" = NEW."job_id" AND j."user_id" <> NEW."user_id"
)
OR EXISTS (
  SELECT 1 FROM "AutopilotRun" r
  WHERE r."id" = NEW."autopilot_run_id" AND r."user_id" <> NEW."user_id"
)
OR EXISTS (
  SELECT 1 FROM "CandidateProfileSnapshot" s
  WHERE s."id" = NEW."profile_snapshot_id" AND s."user_id" <> NEW."user_id"
)
BEGIN
  SELECT RAISE(ABORT, 'JobAssessment tenant mismatch');
END;

CREATE TRIGGER "JobAssessment_tenant_update_guard"
BEFORE UPDATE OF "user_id", "job_id", "autopilot_run_id", "profile_snapshot_id" ON "JobAssessment"
WHEN EXISTS (
  SELECT 1 FROM "Job" j
  WHERE j."id" = NEW."job_id" AND j."user_id" <> NEW."user_id"
)
OR EXISTS (
  SELECT 1 FROM "AutopilotRun" r
  WHERE r."id" = NEW."autopilot_run_id" AND r."user_id" <> NEW."user_id"
)
OR EXISTS (
  SELECT 1 FROM "CandidateProfileSnapshot" s
  WHERE s."id" = NEW."profile_snapshot_id" AND s."user_id" <> NEW."user_id"
)
BEGIN
  SELECT RAISE(ABORT, 'JobAssessment tenant mismatch');
END;

CREATE TRIGGER "ShortlistEntry_tenant_insert_guard"
BEFORE INSERT ON "ShortlistEntry"
WHEN EXISTS (
  SELECT 1 FROM "AutopilotRun" r
  WHERE r."id" = NEW."discovery_run_id"
    AND (r."user_id" <> NEW."user_id" OR r."run_type" <> 'DISCOVERY')
)
OR EXISTS (
  SELECT 1 FROM "Job" j
  WHERE j."id" = NEW."job_id" AND j."user_id" <> NEW."user_id"
)
OR EXISTS (
  SELECT 1 FROM "JobAssessment" a
  WHERE a."id" = NEW."assessment_id"
    AND (a."user_id" <> NEW."user_id" OR a."job_id" <> NEW."job_id")
)
BEGIN
  SELECT RAISE(ABORT, 'ShortlistEntry tenant or run mismatch');
END;

CREATE TRIGGER "ShortlistEntry_tenant_update_guard"
BEFORE UPDATE OF "user_id", "discovery_run_id", "job_id", "assessment_id" ON "ShortlistEntry"
WHEN EXISTS (
  SELECT 1 FROM "AutopilotRun" r
  WHERE r."id" = NEW."discovery_run_id"
    AND (r."user_id" <> NEW."user_id" OR r."run_type" <> 'DISCOVERY')
)
OR EXISTS (
  SELECT 1 FROM "Job" j
  WHERE j."id" = NEW."job_id" AND j."user_id" <> NEW."user_id"
)
OR EXISTS (
  SELECT 1 FROM "JobAssessment" a
  WHERE a."id" = NEW."assessment_id"
    AND (a."user_id" <> NEW."user_id" OR a."job_id" <> NEW."job_id")
)
BEGIN
  SELECT RAISE(ABORT, 'ShortlistEntry tenant or run mismatch');
END;

COMMIT;
