import type { Job, JobAssessment, User } from '@prisma/client';
import { parsePreferences } from '@/lib/preferences';
import { verifiedCandidateSnapshot } from '@/lib/profile-memory';
import { assessmentJobContentHash } from '@/lib/assessment-snapshots';

export type EligibilityResult = Readonly<{
  status: 'PASS' | 'FAIL' | 'UNKNOWN';
  reasons: string[];
  factRefs: string[];
  jobContentHash: string;
}>;

const normalized = (value: unknown) => String(value ?? '').trim().toLocaleLowerCase('sv');

function includesAny(haystack: string, needles: string[]): boolean {
  return needles.some((needle) => needle && haystack.includes(normalized(needle)));
}

/**
 * Local, deterministic hard gate. It never invents candidate eligibility and
 * never sends sensitive constraints to a model.
 */
export async function evaluateLocalEligibility(
  user: Pick<User, 'id' | 'preferences_json'>,
  job: Pick<Job, 'title' | 'company' | 'description' | 'url' | 'apply_target' | 'content_hash'>,
  assessment?: Pick<JobAssessment, 'assessment' | 'legitimacy_risk' | 'job_content_hash' | 'invalidated_at'> | null,
): Promise<EligibilityResult> {
  const preferences = parsePreferences(user.preferences_json);
  const facts = await verifiedCandidateSnapshot(user.id);
  const factText = facts.map((fact) => `${fact.canonicalKey} ${normalized(fact.value)}`).join('\n');
  const factRefs = facts.map((fact) => fact.sourceId);
  const ad = normalized(`${job.title}\n${job.company}\n${job.description}`);
  const reasons: string[] = [];
  const unknown: string[] = [];
  const jobContentHash = assessmentJobContentHash(job);

  if (preferences.exclude_companies.some((company) => normalized(job.company).includes(normalized(company)))) {
    reasons.push('EXCLUDED_COMPANY');
  }
  if (includesAny(ad, preferences.exclude_keywords)) reasons.push('EXCLUDED_KEYWORD');
  if (assessment?.invalidated_at || (assessment && assessment.job_content_hash !== jobContentHash)) {
    unknown.push('ASSESSMENT_STALE');
  }
  if (assessment?.legitimacy_risk === 'high') reasons.push('LEGITIMACY_RISK_HIGH');
  const payload = assessment?.assessment && typeof assessment.assessment === 'object'
    ? assessment.assessment as Record<string, unknown>
    : {};
  if (Array.isArray(payload.hard_conflicts) && payload.hard_conflicts.length > 0) {
    reasons.push('PROVEN_HARD_CONFLICT');
  }

  const requiresWorkAuthorization = /arbetstillstånd|work permit|right to work|eu citizen|medborgarskap/.test(ad);
  if (requiresWorkAuthorization && !/(work_authorization|arbetstillstånd|citizenship|medborgarskap)/.test(factText)) {
    unknown.push('WORK_AUTHORIZATION_FACT_REQUIRED');
  }
  const requiresLicense = /(?:b-?körkort|driving licen[cs]e|driver'?s licen[cs]e)/.test(ad);
  if (requiresLicense && !/(driving_license|driver_license|körkort)/.test(factText)) {
    unknown.push('DRIVING_LICENSE_FACT_REQUIRED');
  }
  const requiresSwedish = /(?:flytande|goda kunskaper|krav).{0,35}(?:svenska|swedish)|(?:svenska|swedish).{0,35}(?:flytande|required|krav)/.test(ad);
  if (requiresSwedish && !/(language|språk).*(svenska|swedish)|(svenska|swedish).*(language|språk)/.test(factText)) {
    unknown.push('SWEDISH_LANGUAGE_FACT_REQUIRED');
  }
  if (/bakgrundskontroll|background check|säkerhetsprövning|security clearance/.test(ad)
    && !/(background_check|bakgrundskontroll|security_clearance|säkerhetsprövning)/.test(factText)) {
    unknown.push('BACKGROUND_CHECK_FACT_REQUIRED');
  }

  if (reasons.length > 0) return { status: 'FAIL', reasons, factRefs, jobContentHash };
  if (unknown.length > 0) return { status: 'UNKNOWN', reasons: unknown, factRefs, jobContentHash };
  return { status: 'PASS', reasons: [], factRefs, jobContentHash };
}
