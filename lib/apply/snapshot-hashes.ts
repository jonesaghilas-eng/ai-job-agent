import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { verifiedCandidateSnapshot } from '@/lib/profile-memory';

export type VerifiedSnapshotReference = {
  sourceId: string;
  sourceKind: 'VERIFIED_FACT' | 'VERIFIED_ANSWER';
  canonicalKey: string;
  value: string;
  sensitivity: string;
};

function sha256(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

/**
 * Canonical hash for the only facts that may reach an application. IDs are
 * included so replacing a verified source invalidates every outstanding grant,
 * even when its rendered text happens to be identical.
 */
export function hashVerifiedCandidateSnapshot(
  references: readonly VerifiedSnapshotReference[],
): string {
  const snapshot = references
    .map((reference) => ({
      id: reference.sourceId,
      kind: reference.sourceKind,
      key: reference.canonicalKey,
      value: reference.value,
      sensitivity: reference.sensitivity,
    }))
    .sort((left, right) => `${left.kind}:${left.id}`.localeCompare(`${right.kind}:${right.id}`));
  return sha256(JSON.stringify(snapshot));
}

/** Transaction-local variant used when issuing and consuming capabilities. */
export async function verifiedCandidateSnapshotHash(
  tx: Prisma.TransactionClient,
  userId: string,
): Promise<string> {
  return hashVerifiedCandidateSnapshot(await verifiedCandidateSnapshot(userId, tx));
}

/**
 * Hash the exact stored CV source: decoded bytes for an uploaded file, or exact
 * text for the deterministic host-rendered fallback. Filenames are metadata
 * and deliberately do not alter the content identity.
 */
export function cvSourceDocumentHash(input: {
  cvFile?: string | null;
  cvText?: string | null;
}): string | null {
  if (input.cvFile) {
    const bytes = Buffer.from(input.cvFile, 'base64');
    return bytes.length > 0 ? sha256(bytes) : null;
  }
  if (input.cvText?.trim()) return sha256(input.cvText);
  return null;
}

export const NO_CV_DOCUMENT_HASH = sha256('nexus:no-cv-document:v1');

/** Material job/apply identity. Any ad text, canonical URL or destination
 * change invalidates capabilities before an irreversible action. */
export function jobSnapshotHash(input: {
  id: string;
  title: string;
  company: string;
  description: string;
  url: string;
  applyTarget?: string | null;
  contentHash?: string | null;
}): string {
  return sha256(JSON.stringify({
    version: 'nexus-job-snapshot-v1',
    id: input.id,
    title: input.title,
    company: input.company,
    description: input.description,
    url: input.url,
    applyTarget: input.applyTarget ?? null,
    contentHash: input.contentHash ?? null,
  }));
}
