-- Old auto_apply/auto-create toggles were not separate, versions-bound
-- authorizations. Revoke those implicit rights once during upgrade. Users can
-- re-enable each right explicitly in Profile after reading the current policy.

BEGIN IMMEDIATE;

UPDATE "User"
SET "preferences_json" = json_set(
  COALESCE(NULLIF("preferences_json", ''), '{}'),
  '$.email_send_consent_version', '',
  '$.cv_upload_consent_version', '',
  '$.terms_consent_version', '',
  '$.portal_account_consent_version', '',
  '$.apply_account_auto_create', json('false')
)
WHERE "preferences_json" IS NOT NULL;

COMMIT;
