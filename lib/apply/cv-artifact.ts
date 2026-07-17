import { createHash } from 'node:crypto';
import type { Job, Prisma, User } from '@prisma/client';
import { buildGeneratedCvPdf } from '../generated-cv-pdf';
import {
  assertGroundedDocumentProvenance,
  groundedJobContentHash,
  groundedResumeCanonicalText,
  renderGroundedResumeText,
  type GroundedResumeDoc,
} from '../grounded-documents';
import { cvSourceDocumentHash } from './snapshot-hashes';

type CvArtifactDb = Pick<Prisma.TransactionClient, 'profileNode'>;
type CvArtifactUser = Pick<
  User,
  'id' | 'name' | 'email' | 'cv_file' | 'cv_filename' | 'cv_mime' | 'cv_text'
>;
type CvArtifactJob = Pick<Job, 'id' | 'title' | 'company' | 'description'>;

export type CurrentCvUpload = {
  bytes: Buffer;
  filename: string;
  mime: string;
  documentHash: string;
  source: 'TAILORED_CV' | 'ORIGINAL_CV';
  artifactId: string | null;
};

function sha256(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function looksLikeGroundedResume(value: unknown): value is GroundedResumeDoc {
  const candidate = record(value);
  return Boolean(
    candidate &&
    typeof candidate.name === 'string' &&
    typeof candidate.headline === 'string' &&
    (candidate.location === null || typeof candidate.location === 'string') &&
    (candidate.email === null || typeof candidate.email === 'string') &&
    (candidate.phone === null || typeof candidate.phone === 'string') &&
    Array.isArray(candidate.links) &&
    typeof candidate.summary === 'string' &&
    Array.isArray(candidate.experience) &&
    Array.isArray(candidate.skills) &&
    Array.isArray(candidate.education) &&
    record(candidate.provenance),
  );
}

function safeFilenamePart(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/gi, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 60) || 'Jobb';
}

function tailoredUpload(
  artifactId: string,
  resume: GroundedResumeDoc,
  user: CvArtifactUser,
  job: CvArtifactJob,
  currentFactHash: string,
): CurrentCvUpload | null {
  try {
    assertGroundedDocumentProvenance(resume.provenance);
    if (resume.provenance.artifactType !== 'TAILORED_CV') return null;
    if (resume.provenance.jobContentHash !== groundedJobContentHash(job)) return null;
    if (resume.provenance.factSnapshotHash !== currentFactHash) return null;
    if (resume.provenance.sourceDocumentHash !== cvSourceDocumentHash({
      cvFile: user.cv_file,
      cvText: user.cv_text,
    })) return null;
    if (resume.provenance.documentHash !== sha256(groundedResumeCanonicalText(resume))) {
      return null;
    }
    const bytes = buildGeneratedCvPdf({
      name: resume.name,
      email: resume.email,
      cvText: renderGroundedResumeText(resume),
    });
    return {
      bytes,
      filename: `Nexus-CV-${safeFilenamePart(job.title)}.pdf`,
      mime: 'application/pdf',
      documentHash: sha256(bytes),
      source: 'TAILORED_CV',
      artifactId,
    };
  } catch {
    return null;
  }
}

/**
 * Resolve the exact bytes the host may attach for this job. A current grounded
 * tailored artifact wins; stale/tampered artifacts are ignored and the
 * immutable original is used. The returned hash is over the actual bytes, so a
 * CV_UPLOAD grant and the worker response bind to precisely the same file.
 */
export async function resolveCurrentCvUpload(
  db: CvArtifactDb,
  user: CvArtifactUser,
  job: CvArtifactJob,
  currentFactHash: string,
): Promise<CurrentCvUpload | null> {
  const artifacts = await db.profileNode.findMany({
    where: {
      user_id: user.id,
      kind: 'document_artifact',
    },
    orderBy: { updated_at: 'desc' },
    take: 100,
    select: { id: true, value: true },
  });
  for (const artifact of artifacts) {
    const wrapper = record(artifact.value);
    if (
      wrapper?.artifactType !== 'TAILORED_CV' ||
      wrapper.jobId !== job.id ||
      !looksLikeGroundedResume(wrapper.content)
    ) continue;
    const upload = tailoredUpload(
      artifact.id,
      wrapper.content,
      user,
      job,
      currentFactHash,
    );
    if (upload) return upload;
  }

  if (user.cv_file) {
    const bytes = Buffer.from(user.cv_file, 'base64');
    if (bytes.length > 0) {
      return {
        bytes,
        filename: user.cv_filename || 'CV.pdf',
        mime: user.cv_mime || 'application/octet-stream',
        documentHash: sha256(bytes),
        source: 'ORIGINAL_CV',
        artifactId: null,
      };
    }
  }
  if (!user.cv_text.trim()) return null;
  const bytes = buildGeneratedCvPdf({
    name: user.name,
    email: user.email,
    cvText: user.cv_text,
  });
  return {
    bytes,
    filename: 'Generated-CV.pdf',
    mime: 'application/pdf',
    documentHash: sha256(bytes),
    source: 'ORIGINAL_CV',
    artifactId: null,
  };
}

export async function persistGroundedResumeArtifact(
  db: CvArtifactDb,
  userId: string,
  job: CvArtifactJob | null,
  resume: GroundedResumeDoc,
): Promise<string> {
  assertGroundedDocumentProvenance(resume.provenance);
  if (resume.provenance.artifactType !== 'TAILORED_CV') {
    throw new Error('INVALID_TAILORED_CV_ARTIFACT');
  }
  if (resume.provenance.jobContentHash !== groundedJobContentHash(job)) {
    throw new Error('TAILORED_CV_JOB_SNAPSHOT_MISMATCH');
  }
  if (resume.provenance.documentHash !== sha256(groundedResumeCanonicalText(resume))) {
    throw new Error('TAILORED_CV_DOCUMENT_HASH_MISMATCH');
  }
  const artifactId = `grounded-cv:${userId}:${resume.provenance.documentHash}`;
  await db.profileNode.upsert({
    where: { id: artifactId },
    create: {
      id: artifactId,
      user_id: userId,
      kind: 'document_artifact',
      key: resume.provenance.documentHash,
      source: resume.provenance.promptVersion,
      value: {
        artifactType: 'TAILORED_CV',
        jobId: job?.id ?? null,
        content: resume,
        provenance: resume.provenance,
      } as unknown as Prisma.InputJsonValue,
    },
    update: {},
  });
  return artifactId;
}
