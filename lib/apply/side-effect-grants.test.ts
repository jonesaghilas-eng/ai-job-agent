import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  sideEffectGrantInternals,
  sideEffectHash,
  verifyEmailRecipient,
} from './side-effect-grants';
import { PORTAL_ACCOUNT_CONSENT_VERSION } from '../apply-account';
import { AUTONOMY_POLICY_VERSION } from '../autonomy/policy';
import {
  cvSourceDocumentHash,
  hashVerifiedCandidateSnapshot,
  jobSnapshotHash,
} from './snapshot-hashes';

describe('generic side-effect grant policy', () => {
  it('binds portal-account consent to the current autonomy policy version', () => {
    assert.equal(PORTAL_ACCOUNT_CONSENT_VERSION, AUTONOMY_POLICY_VERSION);
  });

  it('accepts only an exact structured application recipient', () => {
    assert.equal(verifyEmailRecipient({
      recipient: 'jobs@example.se',
      applyMethod: 'EMAIL',
      applyTarget: 'mailto:jobs@example.se?subject=application',
      jobUrl: 'https://example.se/jobs/1',
    }), 'STRUCTURED_TARGET');
    assert.equal(verifyEmailRecipient({
      recipient: 'attacker@example.net',
      applyMethod: 'EMAIL',
      applyTarget: 'jobs@example.se',
      jobUrl: 'https://example.se/jobs/1',
    }), null);
  });

  it('permits a same-company-domain recipient but never public mail or ATS domains', () => {
    assert.equal(verifyEmailRecipient({
      recipient: 'career@example.se',
      applyMethod: 'FORM',
      applyTarget: 'https://example.se/jobs/apply',
      jobUrl: 'https://example.se/jobs/1',
    }), 'VERIFIED_JOB_DOMAIN');
    assert.equal(verifyEmailRecipient({
      recipient: 'example@gmail.com',
      applyMethod: 'FORM',
      applyTarget: 'https://example.se/jobs/apply',
      jobUrl: 'https://example.se/jobs/1',
    }), null);
    assert.equal(verifyEmailRecipient({
      recipient: 'apply@company.teamtailor.com',
      applyMethod: 'FORM',
      applyTarget: 'https://company.teamtailor.com/jobs/1',
      jobUrl: 'https://company.teamtailor.com/jobs/1',
    }), null);
  });

  it('canonicalizes snapshot hashes and rejects non-HTTPS origins', () => {
    assert.equal(sideEffectHash({ b: 2, a: 1 }), sideEffectHash({ a: 1, b: 2 }));
    assert.equal(sideEffectGrantInternals.normalizeOrigin('https://jobs.example.se/path'), 'https://jobs.example.se');
    assert.equal(sideEffectGrantInternals.normalizeOrigin('http://jobs.example.se/path'), null);
    assert.equal(sideEffectGrantInternals.normalizeOrigin('file:///tmp/test'), null);
    assert.equal(
      sideEffectGrantInternals.allowedCurrentOrigin(
        'https://company.teamtailor.com/form',
        'https://example.se/jobs/1',
        'https://company.teamtailor.com/jobs/1',
      ),
      true,
    );
    assert.equal(
      sideEffectGrantInternals.allowedCurrentOrigin(
        'https://attacker.teamtailor.com/form',
        'https://example.se/jobs/1',
        'https://company.teamtailor.com/jobs/1',
      ),
      false,
    );
  });

  it('hashes only canonical verified references and exact CV content', () => {
    const facts = [
      {
        sourceId: 'fact-b',
        sourceKind: 'VERIFIED_FACT' as const,
        canonicalKey: 'city',
        value: 'Stockholm',
        sensitivity: 'SENSITIVE',
      },
      {
        sourceId: 'fact-a',
        sourceKind: 'VERIFIED_FACT' as const,
        canonicalKey: 'role',
        value: 'Engineer',
        sensitivity: 'NORMAL',
      },
    ];
    assert.equal(
      hashVerifiedCandidateSnapshot(facts),
      hashVerifiedCandidateSnapshot([...facts].reverse()),
    );
    assert.notEqual(
      hashVerifiedCandidateSnapshot(facts),
      hashVerifiedCandidateSnapshot([{ ...facts[0], value: 'Göteborg' }, facts[1]]),
    );

    const bytes = Buffer.from('exact cv bytes');
    assert.equal(
      cvSourceDocumentHash({ cvFile: bytes.toString('base64'), cvText: 'ignored' }),
      createHash('sha256').update(bytes).digest('hex'),
    );
    assert.equal(
      cvSourceDocumentHash({ cvText: 'exact cv text' }),
      createHash('sha256').update('exact cv text').digest('hex'),
    );
  });

  it('invalidates side-effect authority on any material job-ad change', () => {
    const job = {
      id: 'job-1',
      title: 'Engineer',
      company: 'Example AB',
      description: 'Build secure systems',
      url: 'https://example.se/jobs/1',
      applyTarget: 'https://example.se/jobs/1/apply',
      contentHash: 'source-hash-v1',
    };
    const initial = jobSnapshotHash(job);
    assert.notEqual(initial, jobSnapshotHash({ ...job, description: 'Changed requirements' }));
    assert.notEqual(initial, jobSnapshotHash({ ...job, applyTarget: 'https://example.se/jobs/2/apply' }));
    assert.notEqual(initial, jobSnapshotHash({ ...job, contentHash: 'source-hash-v2' }));
  });
});
