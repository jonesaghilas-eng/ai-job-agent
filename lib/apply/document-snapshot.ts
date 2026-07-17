import { createHash } from 'node:crypto';
import { cvSourceDocumentHash, NO_CV_DOCUMENT_HASH } from './snapshot-hashes';

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, nested]) => [key, canonical(nested)]),
    );
  }
  return value;
}

/**
 * FINAL_SUBMIT document identity. CV_UPLOAD intentionally uses only the exact
 * CV source hash; committing an application binds the CV plus the exact latest
 * cover-letter/audit pair so an edit invalidates every outstanding grant.
 */
export function submissionDocumentHash(input: {
  cvFile?: string | null;
  cvText?: string | null;
  cvUploadDocumentHash?: string | null;
  coverLetter?: string | null;
  coverLetterAuditJson?: string | null;
}): string {
  const cvUploadDocumentHash = input.cvUploadDocumentHash &&
    /^[a-f0-9]{64}$/.test(input.cvUploadDocumentHash)
    ? input.cvUploadDocumentHash
    : null;
  return sha256(JSON.stringify(canonical({
    version: 'submission-documents-v2',
    cvUploadDocumentHash: cvUploadDocumentHash ?? cvSourceDocumentHash({
        cvFile: input.cvFile,
        cvText: input.cvText,
      }) ?? NO_CV_DOCUMENT_HASH,
    coverLetterHash: input.coverLetter ? sha256(input.coverLetter) : null,
    coverLetterAuditHash: input.coverLetterAuditJson
      ? sha256(input.coverLetterAuditJson)
      : null,
  })));
}
