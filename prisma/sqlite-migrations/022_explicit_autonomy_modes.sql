-- Existing installations enter safe review-first mode. This preserves
-- discovery and document preparation while ensuring no irreversible right is
-- inferred from a legacy boolean.
BEGIN IMMEDIATE;

UPDATE "User"
SET "preferences_json" = json_set(
  COALESCE(NULLIF("preferences_json", ''), '{}'),
  '$.autonomy_mode', 'REVIEW_EACH',
  '$.autonomy_enabled', json('true'),
  '$.auto_submit', json('false'),
  '$.submit_consent_version', ''
);

COMMIT;
