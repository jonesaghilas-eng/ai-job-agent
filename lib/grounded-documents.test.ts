import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assertGroundedDocumentProvenance,
  UngroundedDocumentError,
  validateGroundedClaim,
  type DocumentProvenance,
} from './grounded-documents';
import type { VerifiedCandidateReference } from './profile-memory';

const fact: VerifiedCandidateReference = {
  value: 'Ökade försäljningen med 18 procent under 2024',
  sourceKind: 'VERIFIED_FACT',
  sourceId: 'fact-sales',
  canonicalKey: 'achievement_sales',
  sensitivity: 'NORMAL',
  source: 'profile_manual',
  aliases: [],
};

test('grounded claims require existing verified fact ids', () => {
  const facts = new Map([[fact.sourceId, fact]]);
  assert.throws(
    () => validateGroundedClaim(
      { text: 'Jag ökade försäljningen.', fact_ids: ['missing-fact'] },
      'paragraphs.0',
      facts,
      '',
    ),
    UngroundedDocumentError,
  );
  assert.throws(
    () => validateGroundedClaim(
      { text: 'Jag ökade försäljningen.', fact_ids: [] },
      'paragraphs.0',
      facts,
      '',
    ),
    UngroundedDocumentError,
  );
});

test('grounded claims reject invented numeric assertions', () => {
  const facts = new Map([[fact.sourceId, fact]]);
  assert.throws(
    () => validateGroundedClaim(
      { text: 'Jag ökade försäljningen med 75 procent.', fact_ids: [fact.sourceId] },
      'paragraphs.0',
      facts,
      '',
    ),
    /ungrounded numeric assertion/,
  );
  const mapping = validateGroundedClaim(
    { text: 'Jag ökade försäljningen med 18 procent under 2024.', fact_ids: [fact.sourceId] },
    'paragraphs.0',
    facts,
    '',
  );
  assert.deepEqual(mapping.factIds, [fact.sourceId]);
});

test('grounded claims reject added unsupported details even when some words match', () => {
  const facts = new Map([['fact-cs', {
    ...fact,
    sourceId: 'fact-cs',
    canonicalKey: 'experience_customer_service',
    value: 'Worked in customer service at Power',
  }]]);
  assert.throws(
    () => validateGroundedClaim(
      { text: 'Worked in customer service and designed national logistics systems', fact_ids: ['fact-cs'] },
      'paragraphs.0',
      facts,
      '',
    ),
    /no lexical support/,
  );
});

test('a fact id cannot be attached to an unrelated claim', () => {
  const facts = new Map([[fact.sourceId, fact]]);
  assert.throws(
    () => validateGroundedClaim(
      { text: 'Certifierad Kubernetes-arkitekt', fact_ids: [fact.sourceId] },
      'headline',
      facts,
      '',
    ),
    /no lexical support/,
  );
  assert.throws(
    () => validateGroundedClaim(
      { text: 'Prisbelönt expert på försäljning', fact_ids: [fact.sourceId] },
      'summary',
      facts,
      '',
    ),
    /unsupported qualification or achievement/,
  );
});

test('artifact provenance is fail-closed without claim-to-fact mappings', () => {
  const base: DocumentProvenance = {
    version: 'grounded-document-v1',
    artifactType: 'COVER_LETTER',
    jobContentHash: 'a'.repeat(64),
    sourceDocumentHash: 'b'.repeat(64),
    factSnapshotHash: 'c'.repeat(64),
    model: 'openrouter/deepseek/deepseek-v4-flash',
    promptVersion: 'grounded_cover_letter_v1',
    documentHash: 'd'.repeat(64),
    claimToFact: [],
  };
  assert.throws(() => assertGroundedDocumentProvenance(base), UngroundedDocumentError);
  assert.doesNotThrow(() => assertGroundedDocumentProvenance({
    ...base,
    claimToFact: [{ path: 'paragraphs.0', textHash: 'e'.repeat(64), factIds: ['fact-sales'] }],
  }));
  assert.throws(() => assertGroundedDocumentProvenance({
    ...base,
    sourceDocumentHash: '',
    claimToFact: [{ path: 'paragraphs.0', textHash: 'e'.repeat(64), factIds: ['fact-sales'] }],
  }), /no complete verified/);
});
