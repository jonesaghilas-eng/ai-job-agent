import assert from 'node:assert/strict';
import test from 'node:test';
import { submissionDocumentHash } from './document-snapshot';

test('FINAL_SUBMIT document bundle changes for CV, letter or audit edits', () => {
  const base = {
    cvText: 'Verified CV source',
    coverLetter: 'Grounded cover letter',
    coverLetterAuditJson: '{"provenance":"v1"}',
  };
  const digest = submissionDocumentHash(base);
  assert.match(digest, /^[a-f0-9]{64}$/);
  assert.notEqual(submissionDocumentHash({ ...base, cvText: 'Changed CV' }), digest);
  assert.notEqual(
    submissionDocumentHash({ ...base, cvUploadDocumentHash: 'a'.repeat(64) }),
    digest,
  );
  assert.notEqual(submissionDocumentHash({ ...base, coverLetter: 'Changed letter' }), digest);
  assert.notEqual(
    submissionDocumentHash({ ...base, coverLetterAuditJson: '{"provenance":"v2"}' }),
    digest,
  );
  assert.equal(submissionDocumentHash({ ...base }), digest);
});
