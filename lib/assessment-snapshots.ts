import { createHash } from 'node:crypto';
import type { CandidateProfileSnapshot, Prisma, User } from '@prisma/client';
import { prisma } from '@/lib/db';
import {
  parsePreferences,
  type Preferences,
} from '@/lib/preferences';
import {
  verifiedCandidateSnapshot,
  type VerifiedCandidateReference,
} from '@/lib/profile-memory';
import { hashVerifiedCandidateSnapshot } from '@/lib/apply/snapshot-hashes';

export const PROFILE_SNAPSHOT_VERSION = 'candidate-profile-snapshot-v1';
export const ASSESSMENT_INPUT_VERSION = 'job-assessment-input-v1';

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, child]) => [key, canonicalize(child)]),
  );
}

export function canonicalHash(value: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify(canonicalize(value)))
    .digest('hex');
}

/**
 * Preserve the exact fact identity used by scoring without duplicating raw
 * candidate values into another table. A changed value changes valueHash and
 * therefore creates a new immutable snapshot.
 */
export function dataReducedFactSnapshot(
  references: readonly VerifiedCandidateReference[],
): Array<Record<string, unknown>> {
  return references
    .map((reference) => ({
      sourceId: reference.sourceId,
      sourceKind: reference.sourceKind,
      canonicalKey: reference.canonicalKey,
      sensitivity: reference.sensitivity,
      source: reference.source,
      valueHash: canonicalHash(reference.value),
    }))
    .sort((left, right) =>
      `${left.sourceKind}:${left.sourceId}`.localeCompare(`${right.sourceKind}:${right.sourceId}`),
    );
}

/**
 * Only settings that can materially affect sourcing or scoring belong in the
 * profile identity. Free text and hard-constraint values are hashed because
 * they can contain sensitive candidate data.
 */
export function scoringPreferenceSnapshot(preferences: Preferences): Record<string, unknown> {
  return {
    queries: preferences.queries,
    locations: preferences.locations,
    remote: preferences.remote,
    employmentTypes: preferences.employment_types,
    seniority: preferences.seniority,
    minSalary: preferences.min_salary,
    currency: preferences.currency,
    industries: preferences.industries,
    excludedCompanies: preferences.exclude_companies,
    mustHave: preferences.must_have,
    excludedKeywords: preferences.exclude_keywords,
    languages: preferences.languages,
    minScore: preferences.min_score,
    currentRoleHash: canonicalHash(preferences.current_role),
    strategyHash: canonicalHash(preferences.strategy),
    compiledProfileHash: canonicalHash(preferences.compiled_profile),
    workAuthorizationHash: canonicalHash(preferences.work_authorization),
    mustNotClaimHash: canonicalHash(preferences.must_not_claim),
    notesHash: canonicalHash(preferences.notes),
  };
}

export function assessmentJobContentHash(job: {
  content_hash?: string | null;
  title: string;
  company: string;
  description: string;
  url: string;
  apply_target?: string | null;
}): string {
  return job.content_hash || canonicalHash({
    version: 'job-content-fallback-v1',
    title: job.title,
    company: job.company,
    description: job.description,
    url: job.url,
    applyTarget: job.apply_target ?? null,
  });
}

export function jobAssessmentInputHash(input: {
  jobContentHash: string;
  profileSnapshotHash: string;
  scorerVersion: string;
}): string {
  return canonicalHash({
    version: ASSESSMENT_INPUT_VERSION,
    jobContentHash: input.jobContentHash,
    profileSnapshotHash: input.profileSnapshotHash,
    scorerVersion: input.scorerVersion,
  });
}

type SnapshotUser = Pick<User, 'id' | 'preferences_json'>;

/**
 * Return (or atomically activate) the immutable candidate snapshot matching
 * current verified facts and scoring preferences.
 */
export async function ensureActiveCandidateProfileSnapshot(
  user: SnapshotUser,
): Promise<CandidateProfileSnapshot> {
  const references = await verifiedCandidateSnapshot(user.id);
  if (references.length === 0) throw new Error('VERIFIED_CANDIDATE_FACTS_REQUIRED');

  const facts = dataReducedFactSnapshot(references);
  const preferences = scoringPreferenceSnapshot(parsePreferences(user.preferences_json));
  const factHash = hashVerifiedCandidateSnapshot(references);
  const preferenceHash = canonicalHash(preferences);
  const snapshotHash = canonicalHash({
    version: PROFILE_SNAPSHOT_VERSION,
    factHash,
    preferenceHash,
  });

  const active = await prisma.candidateProfileSnapshot.findUnique({
    where: { user_id_snapshot_hash: { user_id: user.id, snapshot_hash: snapshotHash } },
  });
  if (active?.status === 'ACTIVE') return active;

  return prisma.$transaction(async (tx) => {
    const now = new Date();
    const existing = await tx.candidateProfileSnapshot.findUnique({
      where: { user_id_snapshot_hash: { user_id: user.id, snapshot_hash: snapshotHash } },
    });
    await tx.candidateProfileSnapshot.updateMany({
      where: { user_id: user.id, status: 'ACTIVE', ...(existing ? { id: { not: existing.id } } : {}) },
      data: { status: 'SUPERSEDED', superseded_at: now },
    });
    if (existing) {
      return tx.candidateProfileSnapshot.update({
        where: { id: existing.id },
        data: { status: 'ACTIVE', activated_at: now, superseded_at: null },
      });
    }
    const maxVersion = await tx.candidateProfileSnapshot.aggregate({
      where: { user_id: user.id },
      _max: { version: true },
    });
    return tx.candidateProfileSnapshot.create({
      data: {
        user_id: user.id,
        version: (maxVersion._max.version ?? 0) + 1,
        fact_hash: factHash,
        preference_hash: preferenceHash,
        snapshot_hash: snapshotHash,
        facts: facts as Prisma.InputJsonValue,
        preferences: preferences as Prisma.InputJsonValue,
        status: 'ACTIVE',
        activated_at: now,
      },
    });
  });
}

