/**
 * Nexus beta: Three-stage job quality assessment
 *
 * Stage 1: Local deterministic check (duplicates, expired, hard exclusions,
 *          suspicious patterns, missing info)
 * Stage 2: Profile-bound eligibility (language, location, work authorization,
 *          schedule, salary, licenses)
 * Stage 3: DeepSeek structural scoring with evidence and citations
 *
 * Weights (backward compatible):
 *   role_match: 30, experience_evidence: 25, practical_constraints: 20,
 *   ad_quality: 15, conditions_growth: 10
 *
 * Queue thresholds:
 *   Recommended: >= 85 points, eligibility PASS, no hard conflicts, full evidence
 *   Review: missing facts or medium uncertainty
 *   Quarantine: concrete high-risk signals or low quality
 */
import { createHash } from 'node:crypto';
import type { User } from '@prisma/client';

// ── Types ────────────────────────────────────────────────────────────────

export interface QualityPrepassResult {
  stage: 'PASS' | 'FAIL' | 'SKIP';
  reason: string;
  details: Record<string, unknown>;
}

export interface EligibilityResult {
  status: 'PASS' | 'FAIL' | 'NEEDS_FACT';
  checks: EligibilityCheck[];
  missingFacts: string[];
  conflicts: string[];
}

export interface EligibilityCheck {
  dimension: string;
  status: 'PASS' | 'FAIL' | 'UNKNOWN' | 'CONFLICT';
  required?: string;
  found?: string;
  reason?: string;
}

export interface JobScore {
  total: number;
  components: {
    role_match: number;
    experience_evidence: number;
    practical_constraints: number;
    ad_quality: number;
    conditions_growth: number;
  };
  evidence: string[];
  hardConflicts: string[];
  vacancyQuality: number;
  careerValue: number;
  eligibility: 'PASS' | 'FAIL' | 'NEEDS_FACT';
  legitimacyRisk: 'LOW' | 'MEDIUM' | 'HIGH';
  confidence: number;
  decision: 'RECOMMENDED' | 'REVIEW' | 'QUARANTINE';
}

// ── Stage 1: Deterministic prepass ───────────────────────────────────────

const SUSPICIOUS_PATTERNS = [
  { pattern: /tj[äa]na \d+[\.\s]*\d+ kr/i, label: 'commission_funnel' },
  { pattern: /obegr[äa]nsad inkomst/i, label: 'unlimited_income_claim' },
  { pattern: /jobba hemifr[åa]n.*tj[äa]na/i, label: 'work_from_home_earn' },
  { pattern: /ingen erfarenhet krävs.*hög lön/i, label: 'no_experience_high_pay' },
  { pattern: /bli din egen chef/i, label: 'be_your_own_boss' },
  { pattern: /g[åa] med i v[åa]rt team.*distribut[öo]r/i, label: 'mlm_distributor' },
  { pattern: /tjäna pengar.*online/i, label: 'earn_money_online' },
  { pattern: /flexibelt.*extrainkomst/i, label: 'flexible_side_income' },
];

export function deterministicPrepass(job: { title: string; company: string; description: string; url: string }): QualityPrepassResult {
  const haystack = `${job.title} ${job.description}`.toLowerCase();

  // Check for suspicious patterns
  for (const { pattern, label } of SUSPICIOUS_PATTERNS) {
    if (pattern.test(haystack)) {
      return {
        stage: 'FAIL',
        reason: `Suspicious pattern detected: ${label}`,
        details: { pattern: label, match: haystack.match(pattern)?.[0] },
      };
    }
  }

  // Check for very short descriptions
  if (job.description.length < 100) {
    return {
      stage: 'FAIL',
      reason: 'Description too short for meaningful assessment',
      details: { descriptionLength: job.description.length },
    };
  }

  // Check for missing critical info
  if (!job.title || job.title.trim().length < 2) {
    return {
      stage: 'FAIL',
      reason: 'Missing or invalid job title',
      details: { title: job.title },
    };
  }

  return { stage: 'PASS', reason: 'Passed deterministic checks', details: {} };
}

// ── Stage 2: Eligibility check ───────────────────────────────────────────

export async function checkEligibility(
  job: { title: string; company: string; description: string; location?: string | null },
  user: User,
): Promise<EligibilityResult> {
  const checks: EligibilityCheck[] = [];
  const missingFacts: string[] = [];
  const conflicts: string[] = [];

  const haystack = `${job.title} ${job.description}`.toLowerCase();
  const prefs = user.preferences_json ? JSON.parse(user.preferences_json) : {};
  const facts = user.profile_facts_json ? JSON.parse(user.profile_facts_json) : {};

  // 1. Language check
  const jobInSwedish = /[åäö]/i.test(haystack);
  checks.push({
    dimension: 'language',
    status: jobInSwedish ? 'PASS' : 'UNKNOWN',
    reason: jobInSwedish ? 'Job posting is in Swedish' : 'Cannot determine language',
  });

  // 2. Location check
  const userLocations: string[] = prefs.locations ?? [];
  const jobLocation = job.location ?? '';
  if (userLocations.length > 0 && jobLocation) {
    const locationMatch = userLocations.some((loc: string) =>
      jobLocation.toLowerCase().includes(loc.toLowerCase()) ||
      haystack.includes(loc.toLowerCase()),
    );
    checks.push({
      dimension: 'location',
      status: locationMatch ? 'PASS' : 'FAIL',
      required: userLocations.join(', '),
      found: jobLocation,
    });
    if (!locationMatch) {
      conflicts.push(`Location mismatch: wanted ${userLocations.join(', ')}, found ${jobLocation}`);
    }
  } else if (!jobLocation) {
    checks.push({ dimension: 'location', status: 'UNKNOWN', reason: 'No location specified in job posting' });
    missingFacts.push('job_location');
  }

  // 3. Work authorization
  if (facts.work_authorization) {
    const requiresCitizenship = /svensk[^a-z]*medborgare|swedish[^a-z]*citizen/i.test(haystack);
    const requiresWorkPermit = /arbetstillst[åa]nd|work[^a-z]*permit/i.test(haystack);
    if (requiresCitizenship && facts.work_authorization !== 'swedish_citizen') {
      checks.push({
        dimension: 'work_authorization',
        status: 'FAIL',
        required: 'Swedish citizenship',
        found: facts.work_authorization,
      });
      conflicts.push('Requires Swedish citizenship');
    } else if (requiresWorkPermit && facts.work_authorization === 'needs_sponsorship') {
      checks.push({
        dimension: 'work_authorization',
        status: 'CONFLICT',
        required: 'Work permit',
        found: 'Needs sponsorship',
      });
      conflicts.push('May require work permit sponsorship');
    } else {
      checks.push({ dimension: 'work_authorization', status: 'PASS' });
    }
  } else {
    checks.push({ dimension: 'work_authorization', status: 'UNKNOWN' });
    missingFacts.push('work_authorization');
  }

  // 4. Driving license
  const requiresDrivingLicense = /k[öo]rkort|driving[^a-z]*licen[cs]e|b-k[öo]rkort/i.test(haystack);
  if (requiresDrivingLicense) {
    if (facts.driving_license) {
      checks.push({
        dimension: 'driving_license',
        status: 'PASS',
        found: facts.driving_license,
      });
    } else {
      checks.push({ dimension: 'driving_license', status: 'FAIL', reason: 'Requires driving license' });
      missingFacts.push('driving_license');
    }
  }

  // 5. Salary expectations
  const salaryPattern = /l[öo]n[:\s]*(\d[\d\s]*)[\.\s]*kr/i;
  const salaryMatch = haystack.match(salaryPattern);
  if (salaryMatch && facts.salary_expectation) {
    checks.push({
      dimension: 'salary',
      status: 'PASS',
      found: `Mentioned: ${salaryMatch[0]}`,
    });
  }

  // Determine overall status
  const hasFail = checks.some((c) => c.status === 'FAIL');
  const hasConflict = conflicts.length > 0;
  const hasMissing = missingFacts.length > 0;

  let status: EligibilityResult['status'] = 'PASS';
  if (hasConflict) status = 'FAIL';
  else if (hasFail) status = 'FAIL';
  else if (hasMissing) status = 'NEEDS_FACT';

  return { status, checks, missingFacts, conflicts };
}

// ── Stage 3: Score calculation from AI assessment ────────────────────────

export function computeFinalScore(aiAssessment: {
  role_match?: number;
  experience_evidence?: number;
  practical_constraints?: number;
  ad_quality?: number;
  conditions_growth?: number;
  evidence?: string[];
  hard_conflicts?: string[];
  vacancy_quality?: number;
  career_value?: number;
  legitimacy_risk?: string;
  confidence?: number;
}): JobScore {
  const components = {
    role_match: Math.min(30, Math.max(0, aiAssessment.role_match ?? 0)),
    experience_evidence: Math.min(25, Math.max(0, aiAssessment.experience_evidence ?? 0)),
    practical_constraints: Math.min(20, Math.max(0, aiAssessment.practical_constraints ?? 0)),
    ad_quality: Math.min(15, Math.max(0, aiAssessment.ad_quality ?? 0)),
    conditions_growth: Math.min(10, Math.max(0, aiAssessment.conditions_growth ?? 0)),
  };

  const total = Object.values(components).reduce((sum, v) => sum + v, 0);
  const hardConflicts = aiAssessment.hard_conflicts ?? [];
  const evidence = aiAssessment.evidence ?? [];
  const confidence = aiAssessment.confidence ?? 0.5;
  const legitimacyRisk = (aiAssessment.legitimacy_risk?.toUpperCase() ?? 'LOW') as 'LOW' | 'MEDIUM' | 'HIGH';

  // Decision logic
  let decision: JobScore['decision'] = 'REVIEW';
  if (
    total >= 85 &&
    hardConflicts.length === 0 &&
    evidence.length >= 3 &&
    confidence >= 0.7 &&
    legitimacyRisk === 'LOW'
  ) {
    decision = 'RECOMMENDED';
  } else if (
    legitimacyRisk === 'HIGH' ||
    total < 50 ||
    hardConflicts.length > 2
  ) {
    decision = 'QUARANTINE';
  }

  return {
    total,
    components,
    evidence,
    hardConflicts,
    vacancyQuality: aiAssessment.vacancy_quality ?? 0,
    careerValue: aiAssessment.career_value ?? 0,
    eligibility: hardConflicts.length > 0 ? 'FAIL' : 'PASS',
    legitimacyRisk,
    confidence,
    decision,
  };
}

// ── Duplicate detection ──────────────────────────────────────────────────

export function computeJobContentHash(job: { title: string; company: string; description: string }): string {
  const normalized = `${job.title}|${job.company}|${job.description}`
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
  return createHash('sha256').update(normalized).digest('hex');
}

// ── Quarantine management ────────────────────────────────────────────────

export interface QuarantineEntry {
  jobId: string;
  reason: string;
  category: 'SUSPICIOUS' | 'LOW_QUALITY' | 'CONFLICT' | 'LEGACY';
  details: Record<string, unknown>;
  quarantinedAt: Date;
  canBeReviewed: boolean;
}

export function classifyQuarantine(job: { title: string; description: string }, score: JobScore): QuarantineEntry['category'] {
  const haystack = `${job.title} ${job.description}`.toLowerCase();

  // Check for commission-only indicators
  if (/endast provision|ren provision|commission.only/i.test(haystack)) {
    return 'SUSPICIOUS';
  }

  // Check for MLM/pyramid indicators  
  if (/mlm|network.marketing|pyramid/i.test(haystack)) {
    return 'SUSPICIOUS';
  }

  if (score.legitimacyRisk === 'HIGH') {
    return 'SUSPICIOUS';
  }

  if (score.total < 50) {
    return 'LOW_QUALITY';
  }

  if (score.hardConflicts.length > 0) {
    return 'CONFLICT';
  }

  return 'LEGACY';
}
