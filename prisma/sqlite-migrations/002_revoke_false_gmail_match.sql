-- A legacy local bundle accepted one generic Teamtailor receipt below the
-- current 0.78 identity threshold. Preserve the audit trail, revoke only the
-- state projection that depended on that receipt, and make the job eligible
-- for a future correct Gmail/portal verification.
UPDATE "SubmissionIntent"
SET status = 'RECOVERING',
    external_ref = NULL,
    verified_at = NULL,
    last_error = 'Felaktig Gmail-matchning återkallad; väntar på jobbunik portal- eller mejlbekräftelse'
WHERE job_key = '09f8e488-446b-4207-b19c-f14a102ebb7d'
  AND external_ref = 'gmail-confirmation:19f50a943e6593e6';

UPDATE "Job"
SET status = 'SUBMIT_UNVERIFIED',
    last_error = 'Submit klickad men inget jobbunikt kvitto har verifierats'
WHERE id = '09f8e488-446b-4207-b19c-f14a102ebb7d'
  AND EXISTS (
    SELECT 1 FROM "SubmissionIntent"
    WHERE job_key = '09f8e488-446b-4207-b19c-f14a102ebb7d'
      AND status = 'RECOVERING'
  );

UPDATE "Application"
SET status = 'SUBMIT_UNVERIFIED'
WHERE job_id = '09f8e488-446b-4207-b19c-f14a102ebb7d'
  AND status = 'SUBMITTED';

UPDATE "ApplyTask"
SET status = 'SUBMIT_UNVERIFIED',
    phase = 'VERIFYING_SUBMISSION',
    lease_until = NULL,
    worker_id = NULL,
    next_attempt_at = NULL,
    last_error = 'Felaktig Gmail-matchning återkallad; ingen ny submit får klickas'
WHERE job_id = '09f8e488-446b-4207-b19c-f14a102ebb7d'
  AND phase = 'VERIFIED_BY_GMAIL_CONFIRMATION';

INSERT OR IGNORE INTO "JobEvent" (id, user_id, job_key, type, payload, source, occurred_at)
SELECT
  'gmail-correction-' || id,
  user_id,
  id,
  'WORKER_STEP',
  json_object(
    'step', 'Gmail-verifiering korrigerad',
    'detail', 'Det tidigare kvittot tillhörde MOVS och verifierar inte detta jobb. Befintlig legitim status behålls; Synsam återgår till osäker submit.',
    'revokedMessageId', '19f50a943e6593e6'
  ),
  'gmail-confirmation-correction',
  CURRENT_TIMESTAMP
FROM "Job"
WHERE id IN (
  '09f8e488-446b-4207-b19c-f14a102ebb7d',
  '7ede7831-2e0b-4dd9-9a68-718251a25097',
  '62e2bd34-61f5-4462-b3d3-fafdc6d337b8',
  '7738b98c-e6d9-42b3-a39a-51ff86f05390',
  '4043db26-7fd9-4625-bda4-34522e855312',
  '0638f666-ea02-4915-a7d5-6e67fc42d6f7'
);
