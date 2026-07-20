import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DEFAULT_PREFERENCES } from './preferences';
import {
  assessmentJobContentHash,
  canonicalHash,
  dataReducedFactSnapshot,
  jobAssessmentInputHash,
  scoringPreferenceSnapshot,
} from './assessment-snapshots';

describe('assessment snapshots', () => {
  it('canonicalizes object keys while preserving meaningful values', () => {
    assert.equal(canonicalHash({ b: 2, a: 1 }), canonicalHash({ a: 1, b: 2 }));
    assert.notEqual(canonicalHash({ a: 1 }), canonicalHash({ a: 2 }));
  });

  it('stores fact hashes rather than raw candidate values', () => {
    const facts = dataReducedFactSnapshot([{
      sourceId: 'fact-1',
      sourceKind: 'VERIFIED_FACT',
      canonicalKey: 'work_authorization',
      value: 'sensitive-value-sentinel',
      sensitivity: 'HIGH',
      source: 'profile_manual',
      aliases: [],
    }]);
    assert.doesNotMatch(JSON.stringify(facts), /sensitive-value-sentinel/);
    assert.deepEqual(facts[0], {
      sourceId: 'fact-1',
      sourceKind: 'VERIFIED_FACT',
      canonicalKey: 'work_authorization',
      sensitivity: 'HIGH',
      source: 'profile_manual',
      valueHash: canonicalHash('sensitive-value-sentinel'),
    });
  });

  it('changes profile identity when a scoring preference changes', () => {
    const before = scoringPreferenceSnapshot(DEFAULT_PREFERENCES);
    const after = scoringPreferenceSnapshot({
      ...DEFAULT_PREFERENCES,
      queries: ['säkerhetsingenjör'],
    });
    assert.notEqual(canonicalHash(before), canonicalHash(after));
  });

  it('binds assessment input to job, profile and scorer versions', () => {
    const base = {
      jobContentHash: 'job-v1',
      profileSnapshotHash: 'profile-v1',
      scorerVersion: 'score-v1',
    };
    assert.notEqual(jobAssessmentInputHash(base), jobAssessmentInputHash({
      ...base,
      profileSnapshotHash: 'profile-v2',
    }));
  });

  it('uses a deterministic fallback when the source has no content hash', () => {
    const job = {
      title: 'Engineer',
      company: 'Example',
      description: 'Build safe systems',
      url: 'https://example.test/jobs/1',
      apply_target: null,
    };
    assert.equal(assessmentJobContentHash(job), assessmentJobContentHash({ ...job }));
  });
});
