import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import type { Prisma, User } from '@prisma/client';
import {
  groundedJobContentHash,
  groundedResumeCanonicalText,
  type GroundedResumeDoc,
} from '../grounded-documents';
import { cvSourceDocumentHash } from './snapshot-hashes';
import { resolveCurrentCvUpload } from './cv-artifact';

const sha256 = (value: string | Uint8Array) =>
  createHash('sha256').update(value).digest('hex');

const user = {
  id: 'user-1',
  name: 'Anna Andersson',
  email: 'anna@example.com',
  cv_file: null,
  cv_filename: null,
  cv_mime: null,
  cv_text: 'Original verifierad revisionskälla',
} as Pick<
  User,
  'id' | 'name' | 'email' | 'cv_file' | 'cv_filename' | 'cv_mime' | 'cv_text'
>;

const job = {
  id: 'job-1',
  title: 'Utvecklare',
  company: 'Example AB',
  description: 'Bygg tillförlitliga system',
};

function resume(factHash: string): GroundedResumeDoc {
  const core = {
    name: 'Anna Andersson',
    headline: 'Verifierad utvecklare',
    location: null,
    email: 'anna@example.com',
    phone: null,
    links: [],
    summary: 'Bygger tillförlitliga system.',
    experience: [],
    skills: ['TypeScript'],
    education: [],
  };
  return {
    ...core,
    provenance: {
      version: 'grounded-document-v1',
      artifactType: 'TAILORED_CV',
      jobContentHash: groundedJobContentHash(job),
      sourceDocumentHash: cvSourceDocumentHash({
        cvFile: user.cv_file,
        cvText: user.cv_text,
      })!,
      factSnapshotHash: factHash,
      model: 'openrouter/test',
      promptVersion: 'grounded_resume_v1',
      documentHash: sha256(groundedResumeCanonicalText(core)),
      claimToFact: [{
        path: 'summary',
        textHash: sha256(core.summary),
        factIds: ['fact-1'],
      }],
    },
  };
}

function dbWithArtifact(document: GroundedResumeDoc) {
  return {
    profileNode: {
      findMany: async () => [{
        id: 'artifact-1',
        value: {
          artifactType: 'TAILORED_CV',
          jobId: job.id,
          content: document,
          provenance: document.provenance,
        },
      }],
    },
  } as unknown as Pick<Prisma.TransactionClient, 'profileNode'>;
}

test('current grounded tailored CV wins and hashes the exact rendered bytes', async () => {
  const factHash = 'b'.repeat(64);
  const upload = await resolveCurrentCvUpload(
    dbWithArtifact(resume(factHash)),
    user,
    job,
    factHash,
  );
  assert.equal(upload?.source, 'TAILORED_CV');
  assert.equal(upload?.artifactId, 'artifact-1');
  assert.equal(upload?.mime, 'application/pdf');
  assert.ok(upload?.filename.includes('Utvecklare'));
  assert.equal(upload?.documentHash, sha256(upload!.bytes));
});

test('a stale grounded artifact is ignored and the immutable original is used', async () => {
  const upload = await resolveCurrentCvUpload(
    dbWithArtifact(resume('c'.repeat(64))),
    user,
    job,
    'd'.repeat(64),
  );
  assert.equal(upload?.source, 'ORIGINAL_CV');
  assert.equal(upload?.artifactId, null);
  assert.equal(upload?.documentHash, sha256(upload!.bytes));
});
