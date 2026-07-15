import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { hasQualifiedSubmissionEvidence, type HostSubmissionEvidence } from './verification.js';

function item(strength: HostSubmissionEvidence['strength'], source: HostSubmissionEvidence['source'], type: HostSubmissionEvidence['type'], key: string): HostSubmissionEvidence {
  return { strength, source, type, hash: `hash-${key}`, correlationKey: key, observedAt: new Date(0).toISOString() };
}

describe('submission evidence qualification', () => {
  it('rejects generic model-like/page success and URL-only signals', () => {
    assert.equal(hasQualifiedSubmissionEvidence([
      item('WEAK', 'HOST_DOM', 'GENERAL_TEXT', 'generic'),
      item('WEAK', 'HOST_DOM', 'CONFIRMATION_URL', 'navigation'),
    ]), false);
  });

  it('accepts one strong provider or correlated portal signal', () => {
    assert.equal(hasQualifiedSubmissionEvidence([
      item('STRONG', 'HOST_NETWORK', 'SUBMISSION_RECEIPT', 'ref-123'),
    ]), true);
    assert.equal(hasQualifiedSubmissionEvidence([
      item('STRONG', 'PORTAL_APPLICATION_LIST', 'PORTAL_APPLICATION_ID', 'row-123'),
    ]), true);
  });

  it('requires two independent medium signals', () => {
    const first = item('MEDIUM', 'HOST_DOM', 'THANK_YOU_PAGE', 'job-1');
    assert.equal(hasQualifiedSubmissionEvidence([first]), false);
    assert.equal(hasQualifiedSubmissionEvidence([first, { ...first }]), false);
    assert.equal(hasQualifiedSubmissionEvidence([
      first,
      item('MEDIUM', 'HOST_NETWORK', 'SUBMISSION_RESPONSE', 'response-1'),
    ]), true);
  });
});
