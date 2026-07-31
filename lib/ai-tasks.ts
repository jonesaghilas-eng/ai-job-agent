import crypto from 'crypto';
import { z } from 'zod';
import type { User } from '@prisma/client';
import { prisma } from './db';
import { logger } from './logger';
import { parsePreferences, QUALITY_BASELINE } from './preferences';
import { NEXUS_NORMAL_MODEL, NEXUS_VISION_MODEL } from './runtime-config';
import { OPENROUTER_CONSENT_VERSION, OPENROUTER_KEYCHAIN_SERVICE, openRouterKeychainAccount, openRouterKeychainRef } from './openrouter';
import { readKeychainSecret } from './keychain';
import {
  runObject,
  runText,
  type LlmConfig,
  type ProviderId,
} from './ai';

/**
 * Provider-agnostic AI tasks (scoring, cover-letter drafting).
 *
 * Each task is idempotent: before calling a model we check AiLog for a matching
 * ai_call_id (a hash of job + action + prompt version + run). On a hit we replay
 * the stored response instead of spending tokens again.
 */

export const PROMPTS = {
  SEARCH_PLAN_V1: 'search_plan_v2_verified_facts',
  SCORE_V1: 'score_v3_verified_facts',
  STRATEGY_V1: 'strategy_v2_grounded_facts',
  COVER_LETTER_V1: 'cover_letter_v2_grounded_facts',
  CRITIQUE_V1: 'critique_v1',
} as const;

function generateAiCallId(jobId: string, action: string, promptVersion: string, runId: string) {
  return crypto
    .createHash('sha256')
    .update(`${jobId}-${action}-${promptVersion}-${runId}`)
    .digest('hex');
}

export const scoreSchema = z.object({
  score: z.number().min(0).max(1),
  quality_score: z.number().min(0).max(1),
  legitimacy_risk: z.enum(['low', 'medium', 'high']),
  confidence: z.number().min(0).max(1),
  breakdown: z.object({
    role_match: z.number().min(0).max(30),
    experience_evidence: z.number().min(0).max(25),
    practical_constraints: z.number().min(0).max(20),
    ad_quality: z.number().min(0).max(15),
    conditions_growth: z.number().min(0).max(10),
  }),
  evidence: z.array(z.object({
    criterion: z.string(),
    evidence: z.string(),
  })).max(12),
  hard_conflicts: z.array(z.string()).max(12),
  reasoning: z.string(),
});
export type JobAssessment = z.infer<typeof scoreSchema>;

const batchScoreSchema = z.object({
  assessments: z.array(z.object({
    job_id: z.string(),
    assessment: scoreSchema,
  })).min(1).max(8),
});

const strategySchema = z.object({
  employer_wants: z.array(z.string()).describe('Top things this employer is really hiring for'),
  candidate_angle: z.string().describe("The strongest positioning of THIS candidate for THIS role"),
  key_points: z.array(z.string()).describe('Concrete experiences/achievements to hit in the letter'),
  tone: z.string().describe('Recommended tone, e.g. confident, warm, technical'),
});
export type JobStrategy = z.infer<typeof strategySchema>;

const critiqueSchema = z.object({
  score: z.number().min(0).max(1).describe('How well the letter fits the ad and the strategy'),
  issues: z.array(z.string()).describe('Concrete weaknesses, if any'),
  revised_letter: z
    .string()
    .nullable()
    .describe('A fully improved letter when the draft is weak; otherwise null'),
});
export type CoverLetterCritique = z.infer<typeof critiqueSchema>;

/** Below this critique score, prefer the model's revised letter. */
export const CRITIQUE_REVISE_THRESHOLD = 0.7;

/**
 * Resolve the LLM configuration for the single-user desktop host. The reusable
 * provider credential is loaded from macOS Keychain by the parent process and
 * is never read from or written to the product database.
 * Returns a cheap config for high-volume scoring and a stronger config for
 * cover letters, or null if the user has not configured a usable key yet.
 */
export interface ResolvedLlm {
  search: LlmConfig;
  score: LlmConfig;
  rerank: LlmConfig;
  cover: LlmConfig;
  browser: LlmConfig;
  vision: LlmConfig;
}

export type LlmUser = Pick<User, 'id' | 'default_provider' | 'default_model' | 'premium_model'>;

export async function resolveLlmForUser(
  user: LlmUser,
): Promise<ResolvedLlm | null> {
  const owner = await prisma.user.findUnique({ where: { id: user.id }, select: { preferences_json: true } });
  const consentVersion = owner ? parsePreferences(owner.preferences_json).external_model_consent_version : '';
  if (consentVersion !== OPENROUTER_CONSENT_VERSION) return null;
  const keyMetadata = await prisma.apiKey.findFirst({
    where: {
      user_id: user.id,
      provider: 'openrouter',
      is_active: true,
      ciphertext: openRouterKeychainRef(user.id),
    },
    select: { id: true },
  });
  if (!keyMetadata) return null;
  const apiKey = (await readKeychainSecret(OPENROUTER_KEYCHAIN_SERVICE, openRouterKeychainAccount(user.id)))?.trim() ?? '';
  if (!apiKey) return null;
  const provider: ProviderId = 'openrouter';

  const base = { provider, apiKey, userId: user.id };
  const normal = { ...base, model: `openrouter/${NEXUS_NORMAL_MODEL}`, fallbackModels: [] };
  const vision = { ...base, model: `openrouter/${NEXUS_VISION_MODEL}`, fallbackModels: [] };
  return {
    search: normal,
    score: normal,
    rerank: normal,
    cover: normal,
    browser: normal,
    vision,
  };
}

const searchPlanSchema = z.object({
  roleFamilies: z.array(z.object({
    role: z.string(),
    queries: z.array(z.string()),
    rationale: z.string(),
    priority: z.number().min(1).max(100),
  })).min(1).max(10),
  queries: z.array(z.string()).min(1).max(60),
  positiveSignals: z.array(z.string()).max(30),
  qualityCriteria: z.array(z.string()).max(20),
  excludedTerms: z.array(z.string()).max(30),
  rationale: z.string(),
});

export type AiSearchPlan = z.infer<typeof searchPlanSchema>;

export async function buildAiSearchPlan(
  cfg: LlmConfig,
  runId: string,
  input: {
    candidateFactRefs: string;
    searchPreferences: string;
    currentQueries: string[];
    exclusions: string[];
    instructions?: string;
  },
): Promise<AiSearchPlan> {
  const { object } = await runObject(cfg, {
    schema: searchPlanSchema,
    system:
      'You design high-recall, high-precision searches for the Swedish job market. Build concise JobTech/Platsbanken search terms only from verified, data-reduced candidate fact references and explicit non-sensitive search preferences. Group adjacent roles into honest role families. Do not invent qualifications or target unrelated occupations. Never generate a query that conflicts with an explicit exclusion. Define quality criteria that distinguish concrete, credible vacancies from vague advertising, perpetual high-volume funnels, misleading earning claims and fake/candidate-pool postings. Judge evidence in each ad rather than banning whole job categories. Queries should be short occupation phrases in Swedish or commonly used English, with selected location variants. Return a structured plan only.',
    prompt:
      `CURRENT TARGETS:\n${input.currentQueries.join('\n')}\n\nEXCLUSIONS:\n${input.exclusions.join('\n') || 'none'}\n\nSEARCH PREFERENCES:\n${input.searchPreferences.slice(0, 8_000)}\n\nVERIFIED CANDIDATE FACT REFS:\n${input.candidateFactRefs.slice(0, 14_000)}${input.instructions ? `\n\nSESSION STEER:\n${input.instructions}` : ''}`,
    tags: ['search_plan', PROMPTS.SEARCH_PLAN_V1],
    budget: { runId, node: 'SEARCH_PLAN' },
  });
  return object;
}

export async function scoreJob(
  cfg: LlmConfig,
  jobId: string,
  job: { title: string; description: string },
  candidateFactRefs: string,
  runId: string,
  searchPreferences = '',
): Promise<JobAssessment> {
  const start = Date.now();
  const action = 'SCORE_JOB';
  const promptVersion = PROMPTS.SCORE_V1;
  const MAX_JOB_DESC = 8_000;
  const MAX_FACTS = 12_000;
  const jobText = `Job title: ${job.title}\nJob description:\n${job.description.slice(0, MAX_JOB_DESC)}`;
  const promptSnapshot =
    `VERIFIED CANDIDATE FACT REFS:\n${candidateFactRefs.slice(0, MAX_FACTS)}\n\n${jobText}` +
    (searchPreferences ? `\n\nNON-SENSITIVE SEARCH PREFERENCES:\n${searchPreferences}` : '');
  const aiCallId = generateAiCallId(jobId, action, promptVersion, runId);

  const existingLog = await prisma.aiLog.findUnique({ where: { ai_call_id: aiCallId } });
  if (existingLog) {
    try {
      const parsed = scoreSchema.partial().safeParse(JSON.parse(existingLog.raw_response));
      if (parsed.success) {
        const fallbackScore = parsed.data.score ?? 0;
        return {
          score: fallbackScore,
          quality_score: parsed.data.quality_score ?? fallbackScore,
          legitimacy_risk: parsed.data.legitimacy_risk ?? 'medium',
          confidence: parsed.data.confidence ?? 0.5,
          breakdown: parsed.data.breakdown ?? {
            role_match: fallbackScore * 30,
            experience_evidence: fallbackScore * 25,
            practical_constraints: fallbackScore * 20,
            ad_quality: fallbackScore * 15,
            conditions_growth: fallbackScore * 10,
          },
          evidence: parsed.data.evidence ?? [],
          hard_conflicts: parsed.data.hard_conflicts ?? [],
          reasoning: parsed.data.reasoning ?? 'No reasoning',
        };
      }
    } catch {
      // Corrupt cached response — fall through and re-score.
    }
  }

  const { object, model: usedModel } = await runObject(cfg, {
    schema: scoreSchema,
    system:
      'You are a strict, evidence-grounded recruitment analyst. Score THIS vacancy for THIS candidate.\n\n' +
      'START WITH THE JOB TITLE. Read the title AND the description together. If the title alone points to a fundamentally different occupation (e.g. retail/shop assistant, factory/production, warehouse, driving, hospitality, kitchen, cleaner) than what the candidate targets and has done, score it 0.2 or below — no matter how generic the overlap (e.g. "communication", "teamwork"). Do NOT reward transferable-skill hand-waving across unrelated professions.\n\n' +
      'For jobs in the right occupation, score on skills, seniority and domain, and weigh CANDIDATE CONTEXT heavily: reward matches to target roles, seniority, locations, industries, languages and must-haves and to the most relevant experience; strongly penalize stated dealbreakers, excluded companies, and every HARD CONSTRAINT (location, work authorization, must-not-claim); lean toward role types that led to past interviews and away from those that led to rejections. Separately judge job quality and legitimacy from the evidence in the ad: concrete employer and duties, plausible requirements, real terms and a credible hiring intent. A category such as sales is never bad by itself; lower quality only when the actual ad looks like vague advertising, a perpetual volume funnel, misleading income claims, a fake/candidate-pool post, or lacks a concrete job.\n\n' +
      QUALITY_BASELINE + '\n\n' +
      'Use exactly these weighted dimensions: role_match 0-30, experience_evidence 0-25, practical_constraints 0-20, ad_quality 0-15, conditions_growth 0-10. Cite decisive evidence from the verified fact references, search preferences or vacancy in the evidence list. Put every proven hard factual conflict in hard_conflicts. confidence reflects how complete and unambiguous the evidence is. quality_score evaluates the vacancy itself. legitimacy_risk estimates whether this is a real, concrete hiring opportunity. score is the weighted total divided by 100 before the legitimacy discount. A strong keyword match cannot rescue a dubious vacancy.',
    prompt: promptSnapshot,
    tags: ['score', promptVersion],
    budget: { runId, node: action },
  });

  // Recompute the total deterministically from the contractual weights. The
  // model supplies evidence and component judgements; code owns the arithmetic.
  const weighted = (
    object.breakdown.role_match +
    object.breakdown.experience_evidence +
    object.breakdown.practical_constraints +
    object.breakdown.ad_quality +
    object.breakdown.conditions_growth
  ) / 100;
  object.quality_score = Math.max(0, Math.min(1, (object.breakdown.ad_quality + object.breakdown.conditions_growth) / 25));
  const legitimacyMultiplier =
    object.legitimacy_risk === 'high' ? 0.3 : object.legitimacy_risk === 'medium' ? 0.75 : 1.0;
  object.score = Math.max(0, Math.min(1, weighted * legitimacyMultiplier));

  await persistLog({
    aiCallId,
    runId,
    jobId,
    action,
    promptVersion,
    modelVersion: usedModel,
    promptSnapshot,
    rawResponse: JSON.stringify(object),
    latencyMs: Date.now() - start,
  });

  return object;
}

/** Score up to eight vacancies in one structured request. The model supplies
 * evidence and component judgements; code recomputes every total. */
export async function scoreJobsBatch(
  cfg: LlmConfig,
  jobs: { id: string; title: string; company: string; description: string; location?: string | null }[],
  candidateFactRefs: string,
  runId: string,
  searchPreferences = '',
): Promise<Map<string, JobAssessment>> {
  const batch = jobs.slice(0, 8);
  if (batch.length === 0) return new Map();
  const { object } = await runObject(cfg, {
    schema: batchScoreSchema,
    system:
      'You are a strict, evidence-grounded Swedish recruitment analyst. Score each vacancy independently for this candidate. ' +
      'Never infer credentials or experience that are not present. Use exactly: role_match 0-30, experience_evidence 0-25, ' +
      'practical_constraints 0-20, ad_quality 0-15, conditions_growth 0-10. Cite decisive evidence. A vague promotional ad, ' +
      'candidate pool, perpetual volume funnel, implausible compensation claim or unclear employer lowers vacancy quality and legitimacy. ' +
      'A job category is never rejected by stereotype. Proven factual conflicts belong in hard_conflicts. Return one assessment for every job_id.',
    prompt: [
      `VERIFIED CANDIDATE FACT REFS:\n${candidateFactRefs.slice(0, 14_000)}`,
      `NON-SENSITIVE SEARCH PREFERENCES:\n${searchPreferences.slice(0, 8_000) || '(none)'}`,
      `VACANCIES:\n${JSON.stringify(batch.map((job) => ({
        job_id: job.id,
        title: job.title,
        company: job.company,
        location: job.location,
        description: job.description.slice(0, 6_000),
      })))}`,
    ].join('\n\n'),
    tags: ['score_batch', PROMPTS.SCORE_V1],
    budget: { runId, node: 'SCORE_BATCH' },
  });

  const requested = new Set(batch.map((job) => job.id));
  const results = new Map<string, JobAssessment>();
  for (const entry of object.assessments) {
    if (!requested.has(entry.job_id) || results.has(entry.job_id)) continue;
    const assessment = entry.assessment;
    const weighted = (
      assessment.breakdown.role_match +
      assessment.breakdown.experience_evidence +
      assessment.breakdown.practical_constraints +
      assessment.breakdown.ad_quality +
      assessment.breakdown.conditions_growth
    ) / 100;
    assessment.quality_score = Math.max(0, Math.min(1,
      (assessment.breakdown.ad_quality + assessment.breakdown.conditions_growth) / 25,
    ));
    const legitimacyMultiplier = assessment.legitimacy_risk === 'high' ? 0.3 : assessment.legitimacy_risk === 'medium' ? 0.75 : 1;
    assessment.score = Math.max(0, Math.min(1, weighted * legitimacyMultiplier));
    results.set(entry.job_id, assessment);
  }
  return results;
}

/**
 * Step 1 of drafting: read the ad + verified fact refs and form a strategy — what the
 * employer is really hiring for and the strongest angle for THIS candidate.
 */
export async function buildStrategy(
  cfg: LlmConfig,
  jobId: string,
  job: { title: string; company: string; description: string },
  candidateFactRefs: string,
  runId: string,
  documentPreferences = '',
): Promise<JobStrategy> {
  const start = Date.now();
  const action = 'BUILD_STRATEGY';
  const promptVersion = PROMPTS.STRATEGY_V1;
  const MAX_JOB_DESC = 8_000;
  const MAX_FACTS = 12_000;
  const promptSnapshot =
    `VERIFIED CANDIDATE FACT REFS:\n${candidateFactRefs.slice(0, MAX_FACTS)}\n\nJob: ${job.title}\nCompany: ${job.company}\nDesc:\n${job.description.slice(0, MAX_JOB_DESC)}` +
    (documentPreferences ? `\n\nNON-SENSITIVE DOCUMENT PREFERENCES:\n${documentPreferences}` : '');
  const aiCallId = generateAiCallId(jobId, action, promptVersion, runId);

  const existingLog = await prisma.aiLog.findUnique({ where: { ai_call_id: aiCallId } });
  if (existingLog) {
    try {
      const parsed = strategySchema.safeParse(JSON.parse(existingLog.raw_response));
      if (parsed.success) return parsed.data;
    } catch {
      // Corrupt cached response — fall through and rebuild the strategy.
    }
  }

  const { object, model: usedModel } = await runObject(cfg, {
    schema: strategySchema,
    system:
      'You are a senior career strategist. Read the job ad and verified candidate fact refs, then produce a concrete application strategy. Ground every candidate angle in those refs; never infer or invent experience, traits, credentials, dates, availability, legal status or achievements.',
    prompt: promptSnapshot,
    tags: ['strategy', promptVersion],
    budget: { runId, node: action },
  });

  await persistLog({
    aiCallId,
    runId,
    jobId,
    action,
    promptVersion,
    modelVersion: usedModel,
    promptSnapshot,
    rawResponse: JSON.stringify(object),
    latencyMs: Date.now() - start,
  });

  return object;
}

export async function generateCoverLetter(
  cfg: LlmConfig,
  jobId: string,
  job: { title: string; company: string; description: string },
  candidateFactRefs: string,
  strategy: JobStrategy,
  runId: string,
  documentPreferences = '',
): Promise<string> {
  const start = Date.now();
  const action = 'GENERATE_COVER_LETTER';
  const promptVersion = PROMPTS.COVER_LETTER_V1;
  const MAX_JOB_DESC = 8_000;
  const MAX_FACTS = 12_000;
  const promptSnapshot =
    `VERIFIED CANDIDATE FACT REFS:\n${candidateFactRefs.slice(0, MAX_FACTS)}\n\nJob: ${job.title}\nCompany: ${job.company}\nDesc:\n${job.description.slice(0, MAX_JOB_DESC)}\n\n` +
    `STRATEGY:\n${JSON.stringify(strategy, null, 2)}` +
    (documentPreferences ? `\n\nNON-SENSITIVE DOCUMENT PREFERENCES:\n${documentPreferences}` : '');
  const aiCallId = generateAiCallId(jobId, action, promptVersion, runId);

  const existingLog = await prisma.aiLog.findUnique({ where: { ai_call_id: aiCallId } });
  if (existingLog) {
    return existingLog.raw_response;
  }

  const { text, model: usedModel } = await runText(cfg, {
    system:
      'Write a specific, non-generic cover letter that executes the provided STRATEGY using only the verified candidate fact references. Never infer or invent a candidate claim. Open with a concrete hook, avoid clichés, keep it under 300 words. Return only the letter text.',
    prompt: promptSnapshot,
    tags: ['cover_letter', promptVersion],
    budget: { runId, node: action },
  });

  await persistLog({
    aiCallId,
    runId,
    jobId,
    action,
    promptVersion,
    modelVersion: usedModel,
    promptSnapshot,
    rawResponse: text,
    latencyMs: Date.now() - start,
  });

  return text;
}

/**
 * Step 3 of drafting: critique the letter against the ad + strategy and, when it
 * falls short, return an improved version in the same call (saves a round trip).
 */
export async function critiqueCoverLetter(
  cfg: LlmConfig,
  jobId: string,
  job: { title: string; company: string; description: string },
  coverLetter: string,
  strategy: JobStrategy,
  runId: string,
): Promise<CoverLetterCritique> {
  const start = Date.now();
  const action = 'CRITIQUE_COVER_LETTER';
  const promptVersion = PROMPTS.CRITIQUE_V1;
  const MAX_JOB_DESC = 8_000;
  const promptSnapshot =
    `Job: ${job.title} @ ${job.company}\nDesc:\n${job.description.slice(0, MAX_JOB_DESC)}\n\n` +
    `STRATEGY:\n${JSON.stringify(strategy)}\n\nLETTER:\n${coverLetter}`;
  const aiCallId = generateAiCallId(jobId, action, promptVersion, runId);

  const existingLog = await prisma.aiLog.findUnique({ where: { ai_call_id: aiCallId } });
  if (existingLog) {
    try {
      const parsed = critiqueSchema.safeParse(JSON.parse(existingLog.raw_response));
      if (parsed.success) return parsed.data;
    } catch {
      // Corrupt cached response — fall through and re-critique.
    }
  }

  const { object, model: usedModel } = await runObject(cfg, {
    schema: critiqueSchema,
    system:
      'You are a demanding hiring manager. Score how well the cover letter fits the ad and executes the strategy (0–1), list concrete weaknesses, and if the letter is weak provide a fully revised letter (else null). Never invent experience the CV does not support.',
    prompt: promptSnapshot,
    tags: ['critique', promptVersion],
    budget: { runId, node: action },
  });

  await persistLog({
    aiCallId,
    runId,
    jobId,
    action,
    promptVersion,
    modelVersion: usedModel,
    promptSnapshot,
    rawResponse: JSON.stringify(object),
    latencyMs: Date.now() - start,
  });

  return object;
}

export async function persistLog(entry: {
  aiCallId: string;
  runId: string;
  jobId: string;
  action: string;
  promptVersion: string;
  modelVersion: string;
  promptSnapshot: string;
  rawResponse: string;
  latencyMs: number;
}) {
  try {
    await prisma.aiLog.create({
      data: {
        ai_call_id: entry.aiCallId,
        run_id: entry.runId,
        job_id: entry.jobId,
        action: entry.action,
        prompt_version: entry.promptVersion,
        model_version: entry.modelVersion,
        prompt_snapshot: entry.promptSnapshot,
        raw_response: entry.rawResponse,
        latency_ms: entry.latencyMs,
      },
    });
  } catch (dbError: unknown) {
    const code =
      typeof dbError === 'object' && dbError !== null && 'code' in dbError
        ? (dbError as { code?: string }).code
        : undefined;
    // Idempotency race: another worker logged the same call first. Safe to ignore.
    if (code === 'P2002') return;
    // A missing parent run (P2003 FK) is silently swallowed — the AI result the
    // caller needs has already been produced.
    if (code === 'P2003') return;

    logger.error({
      event: 'persist_log_failed',
      runId: entry.runId,
      aiCallId: entry.aiCallId,
      action: entry.action,
      error: dbError,
    });

    // Persist a dead-letter record for any unexpected failure so the gap is
    // visible and can be re-driven or audited.
    await prisma.deadLetter.create({
      data: {
        task_type: entry.action,
        payload: {
          aiCallId: entry.aiCallId,
          runId: entry.runId,
          jobId: entry.jobId,
          action: entry.action,
          promptVersion: entry.promptVersion,
          modelVersion: entry.modelVersion,
          promptSnapshot: entry.promptSnapshot,
          rawResponse: entry.rawResponse,
          latencyMs: entry.latencyMs,
        },
        last_error: dbError instanceof Error ? dbError.message : String(dbError),
      },
    }).catch((dlError) => {
      logger.error({ event: 'dead_letter_failed', runId: entry.runId, aiCallId: entry.aiCallId, error: dlError });
    });
  }
}
