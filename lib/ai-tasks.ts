import crypto from 'crypto';
import { z } from 'zod';
import type { User } from '@prisma/client';
import { prisma } from './db';
import { decryptSecret } from './crypto';
import { recordCost } from './budget';
import { QUALITY_BASELINE } from './preferences';
import {
  PROVIDERS,
  providerFromModel,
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
  SCORE_V1: 'score_v2',
  STRATEGY_V1: 'strategy_v1',
  COVER_LETTER_V1: 'cover_letter_v1',
  CRITIQUE_V1: 'critique_v1',
} as const;

function generateAiCallId(jobId: string, action: string, promptVersion: string, runId: string) {
  return crypto
    .createHash('sha256')
    .update(`${jobId}-${action}-${promptVersion}-${runId}`)
    .digest('hex');
}

const scoreSchema = z.object({
  score: z.number().min(0).max(1),
  reasoning: z.string(),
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
 * Resolve the LLM configuration for a user from their stored (encrypted) keys.
 * Returns a cheap config for high-volume scoring and a stronger config for
 * cover letters, or null if the user has not configured a usable key yet.
 */
export interface ResolvedLlm {
  score: LlmConfig;
  cover: LlmConfig;
}

type LlmUser = Pick<User, 'id' | 'default_provider' | 'default_model' | 'premium_model'>;

export async function resolveLlmForUser(user: LlmUser): Promise<ResolvedLlm | null> {
  // IMPORTANT: only consider real LLM-provider keys. The ApiKey table also holds
  // non-LLM secrets (Telegram bot token, session cookies, apply-account password);
  // without this filter the newest of THOSE would be picked and LLM resolution
  // (Telegram agent, scoring, cover letters) would silently break.
  const preferredProvider =
    user.default_provider && user.default_provider in PROVIDERS
      ? (user.default_provider as ProviderId)
      : null;
  // A newly-added key must not silently replace the provider selected in the
  // profile. That previously made an OpenAI import disable DeepSeek-powered
  // Stagehand even though DeepSeek was still the configured default.
  const key =
    (preferredProvider
      ? await prisma.apiKey.findFirst({
          where: {
            user_id: user.id,
            is_active: true,
            provider: preferredProvider,
          },
          orderBy: { updated_at: 'desc' },
        })
      : null) ??
    (await prisma.apiKey.findFirst({
      where: {
        user_id: user.id,
        is_active: true,
        provider: { in: Object.keys(PROVIDERS) },
      },
      orderBy: { updated_at: 'desc' },
    }));
  if (!key) return null;

  const provider = key.provider as ProviderId;
  const info = PROVIDERS[provider];
  if (!info) return null;

  let apiKey: string;
  try {
    apiKey = decryptSecret(key.ciphertext);
  } catch {
    return null;
  }

  const modelsForProvider = info.models.map((m) => m.id);
  // Price/performance sweet-spot: the first balanced non-reasoner model for the
  // active provider. Used for both scoring and cover-letter drafting so we never
  // default to the cheapest model just because it is cheap.
  const valueModel =
    info.models.find((m) => m.tier === 'balanced' && !/reasoner|r1/i.test(m.id))?.id ??
    info.models.find((m) => m.tier === 'cheap' && !/reasoner|r1/i.test(m.id))?.id ??
    info.models.find((m) => !/reasoner|r1/i.test(m.id))?.id ??
    info.models[0]?.id ??
    modelsForProvider[0];
  const cheapest =
    info.models.find((m) => m.tier === 'cheap')?.id ??
    info.models[info.models.length - 1]?.id ??
    modelsForProvider[0];
  // Cover-letter pipeline still includes structured strategy/critique calls, so
  // don't auto-pick R1/reasoner models as the default cover config. Users can
  // explicitly choose R1 for the text-only letter step in a session.
  const strongest =
    info.models.find((m) => m.tier === 'premium' && !/reasoner|r1/i.test(m.id))?.id ??
    info.models.find((m) => m.tier === 'balanced' && !/reasoner|r1/i.test(m.id))?.id ??
    cheapest;

  // Honor the user's explicit picks only if they're a REAL model for the active
  // provider (in the registry). This rejects stale/invalid saved ids (e.g. an
  // old "deepseek-v4-flash") that would otherwise 404 at the provider.
  const isValid = (m: string | null): m is string =>
    !!m && providerFromModel(m) === provider && modelsForProvider.includes(m);
  const isStructuredModel = (m: string | null): m is string =>
    isValid(m) && !/reasoner|r1/i.test(m);
  // Scoring and strategy use structured output. Reasoning-only models are kept
  // for explicit reranking/letter work, never selected as the bulk score model.
  const scoreModel = isStructuredModel(user.default_model) ? user.default_model : valueModel;
  const coverModel = isValid(user.premium_model) ? user.premium_model : valueModel;

  const base = { provider, apiKey, userId: user.id };
  return {
    score: { ...base, model: scoreModel, fallbackModels: modelsForProvider.filter((m) => m !== scoreModel) },
    cover: { ...base, model: coverModel, fallbackModels: modelsForProvider.filter((m) => m !== coverModel) },
  };
}

/** The provider's deep-reasoning model (e.g. DeepSeek R1), if it has one — else null. */
export function reasonerModelFor(provider: ProviderId): string | null {
  const m = PROVIDERS[provider]?.models.find((x) => /reasoner|r1/i.test(x.id));
  return m?.id ?? null;
}

/**
 * Deep re-rank a shortlist with the reasoner (R1) using free text (no JSON, which
 * R1 can't do). V3 scores broadly for speed; R1 then applies deeper judgment to
 * the few finalists. Returns job ids best-first; grounded only in the CV/context.
 * Best-effort: on any parse/error the caller keeps the V3 order.
 */
export async function deepRerank(
  cfg: LlmConfig,
  jobs: { id: string; title: string; company: string; description: string }[],
  cvText: string,
  runId: string,
  ctx = '',
): Promise<string[]> {
  const list = jobs.map((j, i) => `[${i}] ${j.title} @ ${j.company}\n${j.description.slice(0, 400)}`).join('\n\n');
  const { text, usage } = await runText(cfg, {
    system:
      'You are a meticulous career analyst. Rank these jobs for THIS candidate from best to worst fit, grounded ONLY in the CV and context — never invent. Exclude clearly different occupations. Reply with ONLY the [index] numbers in order, best first, comma-separated (e.g. "2,0,5"). No other text.',
    prompt: `CV:\n${cvText}\n\n${ctx ? `Context:\n${ctx}\n\n` : ''}Jobs:\n${list}`,
    tags: ['deep_rerank'],
  });
  await recordCost({ runId, node: 'DEEP_RERANK', model: cfg.model, usage });

  const idx = (text.match(/\d+/g) ?? []).map(Number).filter((n) => n >= 0 && n < jobs.length);
  const seen = new Set<number>();
  const ordered: string[] = [];
  for (const n of idx) if (!seen.has(n)) { seen.add(n); ordered.push(jobs[n].id); }
  for (let i = 0; i < jobs.length; i++) if (!seen.has(i)) ordered.push(jobs[i].id); // append any the model omitted
  return ordered;
}

export async function scoreJob(
  cfg: LlmConfig,
  jobId: string,
  jobDescription: string,
  cvText: string,
  runId: string,
  prefs = '',
): Promise<{ score: number; reasoning: string }> {
  const start = Date.now();
  const action = 'SCORE_JOB';
  const promptVersion = PROMPTS.SCORE_V1;
  const promptSnapshot =
    `CV:\n${cvText}\n\nJob:\n${jobDescription}` +
    (prefs ? `\n\nCANDIDATE CONTEXT:\n${prefs}` : '');
  const aiCallId = generateAiCallId(jobId, action, promptVersion, runId);

  const existingLog = await prisma.aiLog.findUnique({ where: { ai_call_id: aiCallId } });
  if (existingLog) {
    try {
      const parsed = scoreSchema.partial().safeParse(JSON.parse(existingLog.raw_response));
      if (parsed.success) {
        return {
          score: parsed.data.score ?? 0,
          reasoning: parsed.data.reasoning ?? 'No reasoning',
        };
      }
    } catch {
      // Corrupt cached response — fall through and re-score.
    }
  }

  const { object, usage } = await runObject(cfg, {
    schema: scoreSchema,
    system:
      'You are a STRICT recruitment analyst. Score how well this job fits THIS candidate from 0 to 1.\n\n' +
      "OCCUPATION FIT IS THE GATE. First judge whether the job is the same kind of occupation/profession as the candidate's target roles and real experience (see CANDIDATE CONTEXT — 'Roles of interest' and 'Currently works as' — and the CV). If the job is a fundamentally different occupation (e.g. retail/shop assistant, factory/production, warehouse, driving, hospitality) from what the candidate does and is targeting, score it 0.2 or below no matter how generic the overlap (e.g. 'communication', 'teamwork'). Do NOT reward transferable-skill hand-waving across unrelated professions.\n\n" +
      'For jobs in the right occupation, score on skills, seniority and domain, and weigh CANDIDATE CONTEXT heavily: reward matches to target roles, seniority, locations, industries, languages and must-haves and to the most relevant experience; strongly penalize stated dealbreakers, excluded companies, and every HARD CONSTRAINT (location, work authorization, must-not-claim); lean toward role types that led to past interviews and away from those that led to rejections.\n\n' +
      QUALITY_BASELINE + '\n\n' +
      'Be strict — when in doubt, score lower. reasoning: one or two sentences naming the occupation fit, the employer quality, and the main factor.',
    prompt: promptSnapshot,
    tags: ['score', promptVersion],
  });
  await recordCost({ runId, node: action, model: cfg.model, usage });

  await persistLog({
    aiCallId,
    runId,
    jobId,
    action,
    promptVersion,
    modelVersion: cfg.model,
    promptSnapshot,
    rawResponse: JSON.stringify(object),
    latencyMs: Date.now() - start,
  });

  return object;
}

/**
 * Step 1 of drafting: read the ad + CV and form an explicit strategy — what the
 * employer is really hiring for and the strongest angle for THIS candidate.
 */
export async function buildStrategy(
  cfg: LlmConfig,
  jobId: string,
  job: { title: string; company: string; description: string },
  cvText: string,
  runId: string,
  prefs = '',
): Promise<JobStrategy> {
  const start = Date.now();
  const action = 'BUILD_STRATEGY';
  const promptVersion = PROMPTS.STRATEGY_V1;
  const promptSnapshot =
    `CV:\n${cvText}\n\nJob: ${job.title}\nCompany: ${job.company}\nDesc:\n${job.description}` +
    (prefs ? `\n\nCANDIDATE CONTEXT:\n${prefs}` : '');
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

  const { object, usage } = await runObject(cfg, {
    schema: strategySchema,
    system:
      'You are a senior career strategist. Read the job ad and the candidate CV, then produce a concrete application strategy: what this employer actually values, the candidate\'s strongest honest angle, the specific points to hit, and the right tone. Ground everything in the real CV — never invent experience.',
    prompt: promptSnapshot,
    tags: ['strategy', promptVersion],
  });
  await recordCost({ runId, node: action, model: cfg.model, usage });

  await persistLog({
    aiCallId,
    runId,
    jobId,
    action,
    promptVersion,
    modelVersion: cfg.model,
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
  cvText: string,
  strategy: JobStrategy,
  runId: string,
  prefs = '',
): Promise<string> {
  const start = Date.now();
  const action = 'GENERATE_COVER_LETTER';
  const promptVersion = PROMPTS.COVER_LETTER_V1;
  const promptSnapshot =
    `CV:\n${cvText}\n\nJob: ${job.title}\nCompany: ${job.company}\nDesc:\n${job.description}\n\n` +
    `STRATEGY:\n${JSON.stringify(strategy, null, 2)}` +
    (prefs ? `\n\nCANDIDATE CONTEXT (honor tone + guidance; use the relevant experience):\n${prefs}` : '');
  const aiCallId = generateAiCallId(jobId, action, promptVersion, runId);

  const existingLog = await prisma.aiLog.findUnique({ where: { ai_call_id: aiCallId } });
  if (existingLog) {
    return existingLog.raw_response;
  }

  const { text, usage } = await runText(cfg, {
    system:
      'Write a specific, non-generic cover letter that executes the provided STRATEGY: hit its key points, adopt its tone, and map the candidate\'s real experience to this job. Open with a concrete hook, avoid clichés, keep it under 300 words. Return only the letter text.',
    prompt: promptSnapshot,
    tags: ['cover_letter', promptVersion],
  });
  await recordCost({ runId, node: action, model: cfg.model, usage });

  await persistLog({
    aiCallId,
    runId,
    jobId,
    action,
    promptVersion,
    modelVersion: cfg.model,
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
  const promptSnapshot =
    `Job: ${job.title} @ ${job.company}\nDesc:\n${job.description}\n\n` +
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

  const { object, usage } = await runObject(cfg, {
    schema: critiqueSchema,
    system:
      'You are a demanding hiring manager. Score how well the cover letter fits the ad and executes the strategy (0–1), list concrete weaknesses, and if the letter is weak provide a fully revised letter (else null). Never invent experience the CV does not support.',
    prompt: promptSnapshot,
    tags: ['critique', promptVersion],
  });
  await recordCost({ runId, node: action, model: cfg.model, usage });

  await persistLog({
    aiCallId,
    runId,
    jobId,
    action,
    promptVersion,
    modelVersion: cfg.model,
    promptSnapshot,
    rawResponse: JSON.stringify(object),
    latencyMs: Date.now() - start,
  });

  return object;
}

async function persistLog(entry: {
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
    // Best-effort observability must NEVER break a real apply/draft. A missing
    // parent run (P2003 FK) or any other log-write failure is logged and swallowed
    // — the AI result the caller needs has already been produced.
    if (code === 'P2003') {
      console.warn(`persistLog: skipped AI log (no parent run for ${entry.runId}).`);
      return;
    }
    console.error('persistLog: failed to write AI log:', dbError instanceof Error ? dbError.message : dbError);
  }
}
