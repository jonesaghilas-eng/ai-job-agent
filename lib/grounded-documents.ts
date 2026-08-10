import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Job, User } from '@prisma/client';
import { logger } from './logger';
import { runObject, type LlmConfig } from './ai';
import {
  externalModelCandidateSnapshot,
  syncCandidateMemory,
  verifiedCandidateSnapshot,
  type VerifiedCandidateReference,
} from './profile-memory';
import type { JobStrategy } from './ai-tasks';
import {
  cvSourceDocumentHash,
  hashVerifiedCandidateSnapshot,
} from './apply/snapshot-hashes';

const claimSchema = z.object({
  text: z.string().trim().min(1).max(2_000),
  fact_ids: z.array(z.string().trim().min(1)).min(1).max(12),
});

const groundedResumeSchema = z.object({
  headline: claimSchema,
  summary: claimSchema,
  experience: z.array(z.object({
    role: claimSchema,
    company: claimSchema,
    period: claimSchema.nullable(),
    bullets: z.array(claimSchema).min(1).max(8),
  })).max(12),
  skills: z.array(claimSchema).max(40),
  education: z.array(z.object({
    school: claimSchema,
    detail: claimSchema,
    period: claimSchema.nullable(),
  })).max(12),
});

const coverLetterParagraphSchema = z.object({
  text: z.string().trim().min(1).max(300),
  fact_ids: z.array(z.string().trim().min(1)).min(1).max(6),
});

const groundedLetterSchema = z.object({
  paragraphs: z.array(coverLetterParagraphSchema).min(2).max(3),
});

type GroundedClaim = z.infer<typeof claimSchema>;

export type ClaimFactMapping = {
  path: string;
  textHash: string;
  factIds: string[];
};

export type DocumentProvenance = {
  version: 'grounded-document-v1';
  artifactType: 'TAILORED_CV' | 'COVER_LETTER';
  jobContentHash: string;
  sourceDocumentHash: string;
  factSnapshotHash: string;
  model: string;
  promptVersion: string;
  documentHash: string;
  claimToFact: ClaimFactMapping[];
};

export type GroundedResumeDoc = {
  name: string;
  headline: string;
  location: string | null;
  email: string | null;
  phone: string | null;
  links: string[];
  summary: string;
  experience: Array<{
    role: string;
    company: string;
    period: string;
    bullets: string[];
  }>;
  skills: string[];
  education: Array<{ school: string; detail: string; period: string }>;
  provenance: DocumentProvenance;
};

export class UngroundedDocumentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UngroundedDocumentError';
  }
}

function hash(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

function modelFactPrompt(facts: VerifiedCandidateReference[]): string {
  return facts
    .map((fact) => `[FACT ${fact.sourceId}] ${fact.canonicalKey}: ${fact.value}`)
    .join('\n');
}

function numericTokens(value: string): string[] {
  return value.match(/\b\d+(?:[.,]\d+)?%?\b/g) ?? [];
}

const GROUNDING_STOP_WORDS = new Set([
  'and', 'att', 'den', 'det', 'for', 'för', 'from', 'har', 'jag', 'med', 'och',
  'som', 'the', 'till', 'under', 'with', 'year', 'years', 'över',
]);

function groundingTokens(value: string): Set<string> {
  return new Set(value
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length >= 3 && !GROUNDING_STOP_WORDS.has(token)));
}

const HIGH_RISK_ASSERTION_TOKENS = new Set([
  'award', 'awardwinning', 'certified', 'certifierad', 'driven', 'excellent',
  'exceptional', 'expert', 'fluent', 'framgangsrik', 'framgångsrik', 'led',
  'managed', 'modersmal', 'modersmål', 'native', 'passionate', 'prisbelont',
  'prisbelönt', 'senior', 'specialist', 'successful',
]);

function tokenSupported(token: string, evidence: Set<string>): boolean {
  if (evidence.has(token)) return true;
  if (token.length < 6) return false;
  const stem = token.slice(0, Math.max(5, token.length - 3));
  return [...evidence].some((candidate) =>
    candidate.length >= 6 &&
    (candidate.startsWith(stem) || token.startsWith(candidate.slice(0, Math.max(5, candidate.length - 3)))),
  );
}

export function validateGroundedClaim(
  claim: GroundedClaim,
  path: string,
  factsById: Map<string, VerifiedCandidateReference>,
  publicJobText: string,
): ClaimFactMapping {
  const ids = [...new Set(claim.fact_ids)];
  if (ids.length === 0) throw new UngroundedDocumentError(`Claim ${path} has no verified fact id`);
  const cited = ids.map((id) => factsById.get(id));
  if (cited.some((fact) => !fact)) {
    throw new UngroundedDocumentError(`Claim ${path} references an unknown or unverified fact`);
  }
  const evidence = cited.map((fact) => fact!.value).join(' ');
  void publicJobText;
  const evidenceTokens = groundingTokens(evidence);
  const claimTokens = groundingTokens(claim.text);
  const unsupported = [...claimTokens].filter((token) => !tokenSupported(token, evidenceTokens));
  // If nothing in the claim is supported, it is entirely ungrounded.
  if (unsupported.length > 0 && unsupported.length === claimTokens.size) {
    throw new UngroundedDocumentError(`Claim ${path} has no lexical support in its cited facts`);
  }
  // A supported claim still may not introduce unsupported high-risk assertions.
  const unsupportedHighRisk = unsupported.find((token) => HIGH_RISK_ASSERTION_TOKENS.has(token));
  if (unsupportedHighRisk) {
    throw new UngroundedDocumentError(
      `Claim ${path} contains an unsupported qualification or achievement`,
    );
  }
  // Any remaining unsupported token means the claim adds unverified content.
  if (unsupported.length > 0) {
    throw new UngroundedDocumentError(`Claim ${path} has no lexical support in its cited facts`);
  }
  const inventedNumber = numericTokens(claim.text).find((token) => !evidence.includes(token));
  if (inventedNumber) {
    throw new UngroundedDocumentError(`Claim ${path} contains an ungrounded numeric assertion`);
  }
  return {
    path,
    textHash: hash(claim.text),
    factIds: ids,
  };
}

function identityValue(facts: VerifiedCandidateReference[], key: string): string | null {
  return facts.find((fact) =>
    fact.sourceKind === 'VERIFIED_FACT' && fact.canonicalKey === key,
  )?.value ?? null;
}

function jobContent(job: Pick<Job, 'title' | 'company' | 'description'> | null): string {
  return job ? `${job.title}\n${job.company}\n${job.description}` : '';
}

export function groundedJobContentHash(
  job: Pick<Job, 'title' | 'company' | 'description'> | null,
): string {
  return hash(jobContent(job));
}

export function groundedResumeCanonicalText(
  document: Omit<GroundedResumeDoc, 'provenance'> | GroundedResumeDoc,
): string {
  return JSON.stringify({
    name: document.name,
    headline: document.headline,
    location: document.location,
    email: document.email,
    phone: document.phone,
    links: document.links,
    summary: document.summary,
    experience: document.experience,
    skills: document.skills,
    education: document.education,
  });
}

export function renderGroundedResumeText(document: GroundedResumeDoc): string {
  const lines = [
    document.headline,
    [document.location, document.phone, ...document.links].filter(Boolean).join(' · '),
    '',
    'PROFIL',
    document.summary,
  ];
  if (document.experience.length) {
    lines.push('', 'ERFARENHET');
    for (const experience of document.experience) {
      lines.push(
        [experience.role, experience.company, experience.period].filter(Boolean).join(' — '),
        ...experience.bullets.map((bullet) => `• ${bullet}`),
      );
    }
  }
  if (document.skills.length) {
    lines.push('', 'KOMPETENSER', document.skills.join(' · '));
  }
  if (document.education.length) {
    lines.push('', 'UTBILDNING');
    for (const education of document.education) {
      lines.push(
        [education.school, education.detail, education.period].filter(Boolean).join(' — '),
      );
    }
  }
  return lines.join('\n').trim();
}

function sourceDocumentHashOrThrow(user: User): string {
  const sourceDocumentHash = cvSourceDocumentHash({
    cvFile: user.cv_file,
    cvText: user.cv_text,
  });
  if (!sourceDocumentHash) {
    throw new UngroundedDocumentError(
      'Original CV is required as the immutable audit source.',
    );
  }
  return sourceDocumentHash;
}

export async function buildGroundedResume(
  user: User,
  job: Job | null,
  cfg: LlmConfig,
  runId = 'adhoc-resume',
): Promise<GroundedResumeDoc> {
  const sourceDocumentHash = sourceDocumentHashOrThrow(user);
  await syncCandidateMemory(user);
  const [modelFacts, localFacts] = await Promise.all([
    externalModelCandidateSnapshot(user.id),
    verifiedCandidateSnapshot(user.id),
  ]);
  if (modelFacts.length === 0) {
    throw new UngroundedDocumentError(
      'No verified non-sensitive facts are available. Confirm profile facts before generating a CV.',
    );
  }

  const publicJobText = jobContent(job);
  const promptVersion = 'grounded_resume_v1';
  const { object, model } = await runObject(cfg, {
    schema: groundedResumeSchema,
    system: [
      'Create an ATS-friendly résumé using ONLY the supplied verified FACT records.',
      'Every textual claim must cite one or more exact fact_ids that support it.',
      'Never output identity, contact details, demographics, legal status or facts from the job ad as candidate experience.',
      'Omit unsupported experience, dates, employers, skills and achievements.',
      'Do not invent or strengthen numbers. Tailor emphasis, never substance.',
    ].join(' '),
    prompt: [
      job ? `TARGET JOB (public context only):\n${publicJobText.slice(0, 10_000)}` : 'GENERAL RÉSUMÉ',
      `VERIFIED FACTS:\n${modelFactPrompt(modelFacts)}`,
    ].join('\n\n'),
    tags: ['resume_build', promptVersion],
    budget: { runId, node: 'GROUNDED_RESUME_BUILD' },
  });

  const factById = new Map(modelFacts.map((fact) => [fact.sourceId, fact]));
  const mappings: ClaimFactMapping[] = [
    validateGroundedClaim(object.headline, 'headline', factById, publicJobText),
    validateGroundedClaim(object.summary, 'summary', factById, publicJobText),
  ];
  object.experience.forEach((entry, index) => {
    mappings.push(validateGroundedClaim(entry.role, `experience.${index}.role`, factById, publicJobText));
    mappings.push(validateGroundedClaim(entry.company, `experience.${index}.company`, factById, publicJobText));
    if (entry.period) mappings.push(validateGroundedClaim(entry.period, `experience.${index}.period`, factById, publicJobText));
    entry.bullets.forEach((claim, bullet) => {
      mappings.push(validateGroundedClaim(claim, `experience.${index}.bullets.${bullet}`, factById, publicJobText));
    });
  });
  object.skills.forEach((claim, index) => {
    mappings.push(validateGroundedClaim(claim, `skills.${index}`, factById, publicJobText));
  });
  object.education.forEach((entry, index) => {
    mappings.push(validateGroundedClaim(entry.school, `education.${index}.school`, factById, publicJobText));
    mappings.push(validateGroundedClaim(entry.detail, `education.${index}.detail`, factById, publicJobText));
    if (entry.period) mappings.push(validateGroundedClaim(entry.period, `education.${index}.period`, factById, publicJobText));
  });

  const core = {
    name: identityValue(localFacts, 'name') ?? '',
    headline: object.headline.text,
    location: identityValue(localFacts, 'city'),
    email: identityValue(localFacts, 'email'),
    phone: identityValue(localFacts, 'phone'),
    links: ['linkedin', 'portfolio', 'website']
      .map((key) => identityValue(localFacts, key))
      .filter((value): value is string => Boolean(value)),
    summary: object.summary.text,
    experience: object.experience.map((entry) => ({
      role: entry.role.text,
      company: entry.company.text,
      period: entry.period?.text ?? '',
      bullets: entry.bullets.map((claim) => claim.text),
    })),
    skills: object.skills.map((claim) => claim.text),
    education: object.education.map((entry) => ({
      school: entry.school.text,
      detail: entry.detail.text,
      period: entry.period?.text ?? '',
    })),
  };
  const documentHash = hash(groundedResumeCanonicalText(core));
  return {
    ...core,
    provenance: {
      version: 'grounded-document-v1',
      artifactType: 'TAILORED_CV',
      jobContentHash: hash(publicJobText),
      sourceDocumentHash,
      factSnapshotHash: hashVerifiedCandidateSnapshot(localFacts),
      model,
      promptVersion,
      documentHash,
      claimToFact: mappings,
    },
  };
}

export async function generateGroundedCoverLetter(args: {
  user: User;
  job: Pick<Job, 'title' | 'company' | 'description'>;
  cfg: LlmConfig;
  strategy: JobStrategy;
  runId: string;
}): Promise<{ text: string; provenance: DocumentProvenance }> {
  const sourceDocumentHash = sourceDocumentHashOrThrow(args.user);
  await syncCandidateMemory(args.user);
  const [modelFacts, localFacts] = await Promise.all([
    externalModelCandidateSnapshot(args.user.id),
    verifiedCandidateSnapshot(args.user.id),
  ]);
  if (modelFacts.length === 0) {
    throw new UngroundedDocumentError(
      'No verified non-sensitive facts are available. Confirm profile facts before generating a cover letter.',
    );
  }

  const publicJobText = jobContent(args.job);
  const promptVersion = 'grounded_cover_letter_v1';
  const factById = new Map(modelFacts.map((fact) => [fact.sourceId, fact]));

  let object: z.infer<typeof groundedLetterSchema> | undefined;
  let model = '';
  let lastError = '';
  for (let attempt = 0; attempt < 3; attempt++) {
    const extra: string[] = [];
    if (lastError) {
      extra.push(
        `PREVIOUS ATTEMPT FAILED with: "${lastError}".`,
        'Rewrite the letter so it contains NO numbers, years, percentages, counts, dates or quantifiers that are not explicitly present in the cited FACT records.',
        'Keep each paragraph short and strictly qualitative. If a fact has a number, do not repeat the number unless the same number is also in the fact text.',
      );
    }
    const result = await runObject(args.cfg, {
      schema: groundedLetterSchema,
      system: [
        'Write a concise professional cover letter using ONLY the supplied verified FACT records.',
        'Every paragraph must cite exact fact_ids that support every candidate claim in that paragraph.',
        'Cite facts only in the fact_ids array; do NOT include `[FACT ...]` markers or fact ids in the paragraph text.',
        'Limit the letter to at most 3 short paragraphs. Each paragraph must be under 240 characters (about 40 words).',
        'Never add identity/contact data; the trusted host adds the signature locally.',
        'Never infer credentials, traits, motivation, availability, language, legal status, numbers or achievements.',
        'Job-ad facts may shape relevance but may not be presented as candidate facts.',
        ...extra,
      ].join(' '),
      prompt: [
        `TARGET JOB:\n${publicJobText.slice(0, 10_000)}`,
        `STRATEGY (may guide emphasis only):\n${JSON.stringify(args.strategy)}`,
        `VERIFIED FACTS:\n${modelFactPrompt(modelFacts)}`,
      ].join('\n\n'),
      tags: ['cover_letter', `${promptVersion}:${attempt}`],
      budget: { runId: args.runId, node: 'GROUNDED_COVER_LETTER' },
    });
    object = result.object;
    model = result.model;
    lastError = '';
    try {
      const mappings = object.paragraphs.map((claim, index) =>
        validateGroundedClaim(claim, `paragraphs.${index}`, factById, publicJobText),
      );
      const signatureName = identityValue(localFacts, 'name');
      const text = [
        ...object.paragraphs.map((claim) => claim.text.trim()),
        signatureName ? `Vänliga hälsningar,\n${signatureName}` : 'Vänliga hälsningar',
      ].join('\n\n');
      const documentHash = hash(text);
      return {
        text,
        provenance: {
          version: 'grounded-document-v1',
          artifactType: 'COVER_LETTER',
          jobContentHash: hash(publicJobText),
          sourceDocumentHash,
          factSnapshotHash: hashVerifiedCandidateSnapshot(localFacts),
          model,
          promptVersion,
          documentHash,
          claimToFact: mappings,
        },
      };
    } catch (e) {
      lastError = e instanceof UngroundedDocumentError ? e.message : String(e);
      logger.warn(`generateGroundedCoverLetter validation failed (attempt ${attempt + 1}):`, { error: lastError, object: JSON.stringify(object), model });
      if (attempt === 2) throw e;
    }
  }

  // Unreachable — loop either returns or throws; kept for type narrowing.
  throw new UngroundedDocumentError(lastError || 'Cover letter could not be grounded after retries');
}

export function assertGroundedDocumentProvenance(
  provenance: DocumentProvenance | null | undefined,
): asserts provenance is DocumentProvenance {
  const digest = /^[a-f0-9]{64}$/;
  if (
    !provenance ||
    provenance.version !== 'grounded-document-v1' ||
    !['TAILORED_CV', 'COVER_LETTER'].includes(provenance.artifactType) ||
    !digest.test(provenance.jobContentHash) ||
    !digest.test(provenance.sourceDocumentHash) ||
    !digest.test(provenance.factSnapshotHash) ||
    !digest.test(provenance.documentHash) ||
    !provenance.model.trim() ||
    !provenance.promptVersion.trim() ||
    provenance.claimToFact.length === 0 ||
    provenance.claimToFact.some((mapping) =>
      !mapping.path.trim() ||
      !digest.test(mapping.textHash) ||
      mapping.factIds.length === 0 ||
      mapping.factIds.some((id) => !id.trim()),
    )
  ) {
    throw new UngroundedDocumentError('Document has no complete verified claim-to-fact provenance');
  }
}

/**
 * Revalidate a persisted artifact immediately before autonomous use. Profile,
 * original-CV, job-ad or document edits all invalidate it; merely retaining an
 * old provenance object is never sufficient authority.
 */
export async function assertCurrentGroundedDocument(args: {
  user: User;
  job: Pick<Job, 'title' | 'company' | 'description'>;
  text: string;
  provenance: DocumentProvenance | null | undefined;
  artifactType: DocumentProvenance['artifactType'];
}): Promise<void> {
  assertGroundedDocumentProvenance(args.provenance);
  if (args.provenance.artifactType !== args.artifactType) {
    throw new UngroundedDocumentError('Grounded artifact type does not match its use');
  }
  if (args.provenance.documentHash !== hash(args.text)) {
    throw new UngroundedDocumentError('Grounded artifact content changed after verification');
  }
  if (args.provenance.jobContentHash !== hash(jobContent(args.job))) {
    throw new UngroundedDocumentError('Job content changed after document generation');
  }
  if (args.provenance.sourceDocumentHash !== sourceDocumentHashOrThrow(args.user)) {
    throw new UngroundedDocumentError('Original CV changed after document generation');
  }
  await syncCandidateMemory(args.user);
  const [localFacts, modelFacts] = await Promise.all([
    verifiedCandidateSnapshot(args.user.id),
    externalModelCandidateSnapshot(args.user.id),
  ]);
  if (args.provenance.factSnapshotHash !== hashVerifiedCandidateSnapshot(localFacts)) {
    throw new UngroundedDocumentError('Verified candidate facts changed after document generation');
  }
  const currentFactIds = new Set(modelFacts.map((fact) => fact.sourceId));
  if (args.provenance.claimToFact.some((mapping) =>
    mapping.factIds.some((factId) => !currentFactIds.has(factId)),
  )) {
    throw new UngroundedDocumentError('Grounded artifact references a stale fact');
  }
}
