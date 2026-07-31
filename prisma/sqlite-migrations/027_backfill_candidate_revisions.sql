-- Every current canonical fact/answer receives an immutable revision so new
-- reports can bind to historical truth immediately after upgrade.
BEGIN IMMEDIATE;

INSERT INTO "CandidateFactRevision" (
  "id", "user_id", "fact_id", "revision", "key", "value", "ciphertext",
  "scope", "scope_key", "status", "source", "confidence", "sensitivity",
  "signature", "use_count", "last_used_at", "valid_from", "valid_to", "created_at"
)
SELECT
  'legacy-fact-revision:' || fact."id",
  fact."user_id",
  fact."id",
  1,
  fact."key",
  fact."value",
  NULL,
  'GLOBAL',
  '',
  CASE WHEN fact."verified" THEN 'VERIFIED' ELSE 'PROPOSED' END,
  fact."source",
  fact."confidence",
  fact."sensitivity",
  'legacy-fact:' || fact."id",
  0,
  NULL,
  fact."created_at",
  NULL,
  fact."created_at"
FROM "CandidateFact" AS fact
WHERE NOT EXISTS (
  SELECT 1 FROM "CandidateFactRevision" AS revision
  WHERE revision."user_id" = fact."user_id" AND revision."fact_id" = fact."id"
);

INSERT INTO "CandidateAnswerRevision" (
  "id", "user_id", "answer_id", "revision", "key", "canonical_question",
  "answer", "ciphertext", "scope", "scope_key", "status", "source",
  "confidence", "sensitivity", "signature", "use_count", "last_used_at",
  "valid_from", "valid_to", "created_at"
)
SELECT
  'legacy-answer-revision:' || answer."id",
  answer."user_id",
  answer."id",
  1,
  answer."key",
  answer."canonical_question",
  answer."answer",
  NULL,
  'GLOBAL',
  '',
  CASE WHEN answer."verified" THEN 'VERIFIED' ELSE 'PROPOSED' END,
  answer."source",
  answer."confidence",
  answer."sensitivity",
  'legacy-answer:' || answer."id",
  answer."use_count",
  answer."last_used_at",
  answer."created_at",
  NULL,
  answer."created_at"
FROM "CandidateAnswer" AS answer
WHERE NOT EXISTS (
  SELECT 1 FROM "CandidateAnswerRevision" AS revision
  WHERE revision."user_id" = answer."user_id" AND revision."answer_id" = answer."id"
);

COMMIT;
