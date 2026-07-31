import crypto from 'node:crypto';
import type { Prisma, User } from '@prisma/client';
import { prisma } from '@/lib/db';
import { runAsOperator, runWithTenant } from '@/lib/tenant';
import { externalPreferenceSummary, parsePreferences } from '@/lib/preferences';
import { logger } from '@/lib/logger';
import {
  buildDeterministicSearchPlan,
  mergeIntelligentSearchPlan,
  sourceLevelFilter,
  type IntelligentSearchPlan,
} from '@/lib/search-strategy';
import { fetchAllSources } from '@/lib/sources';
import type { SourceCollectionEntry } from '@/lib/sources';
import { canonicalJobUrl, contentHash as sourceContentHash } from '@/lib/sources/types';
import {
  buildAiSearchPlan,
  buildStrategy,
  PROMPTS,
  resolveLlmForUser,
  scoreJobsBatch,
} from '@/lib/ai-tasks';
import { ApplyTaskStatus, providerForApplyUrl, refreshApplyRunCounts } from '@/lib/apply/run';
import { JobEventType, recordRunEvent } from '@/lib/events';
import { runtimeConfig } from '@/lib/runtime-config';
import { WaitpointKind } from '@/lib/waitpoint';
import { executeAutonomousEmailApplication } from '@/lib/apply/host-email-executor';
import {
  externalModelCandidateSnapshot,
  syncCandidateMemory,
  verifiedCandidateSnapshot,
} from '@/lib/profile-memory';
import {
  buildGroundedResume,
  generateGroundedCoverLetter,
  renderGroundedResumeText,
} from '@/lib/grounded-documents';
import {
  persistGroundedResumeArtifact,
  resolveCurrentCvUpload,
} from '@/lib/apply/cv-artifact';
import { hashVerifiedCandidateSnapshot } from '@/lib/apply/snapshot-hashes';
import {
  getAutonomyPolicy,
  canSubmit,
  isSourceAllowed,
  policyHash as hashAutonomyPolicy,
} from '@/lib/autonomy/policy';
import { stockholmBudgetWindow } from '@/lib/budget';
import {
  assessmentJobContentHash,
  canonicalHash,
  ensureActiveCandidateProfileSnapshot,
  jobAssessmentInputHash,
} from '@/lib/assessment-snapshots';
import { buildOutcomeSummary } from '@/lib/learning';
import { isGlobalPauseActive } from '@/lib/runtime-pause';

export const AutopilotRunStatus = {
  PLANNING: 'PLANNING',
  RUNNING: 'RUNNING',
  PAUSED: 'PAUSED',
  COMPLETED: 'COMPLETED',
  COMPLETED_WITH_BLOCKERS: 'COMPLETED_WITH_BLOCKERS',
  CANCELLED: 'CANCELLED',
  FAILED_SYSTEM: 'FAILED_SYSTEM',
} as const;

export const EvaluationTaskStatus = {
  QUEUED: 'QUEUED',
  RUNNING: 'RUNNING',
  RETRY_SCHEDULED: 'RETRY_SCHEDULED',
  COMPLETED: 'COMPLETED',
  FAILED: 'FAILED',
  SKIPPED: 'SKIPPED',
} as const;

export const AutopilotRunType = {
  DISCOVERY: 'DISCOVERY',
  APPLICATION: 'APPLICATION',
  LEGACY: 'LEGACY',
} as const;
export type AutopilotRunType = (typeof AutopilotRunType)[keyof typeof AutopilotRunType];

type SelectionPolicy = {
  minScore: number;
  minQuality: number;
  minConfidence: number;
  maxLegitimacyRisk: 'low' | 'medium';
  manualJobIds: string[];
  sourceMode: 'DISCOVER' | 'SELECTED_ONLY';
  autonomyPolicyVersion: string;
  autonomyPolicyHash: string;
};

type StrategyState = IntelligentSearchPlan & {
  cursor: {
    queryIndex: number;
    offsets: Record<string, number>;
    fetched: number;
    accepted: number;
    sourcingComplete: boolean;
    lastFetchAt?: string;
  };
};

type CreateAutopilotInput = {
  automationSessionId?: string;
  runType?: Exclude<AutopilotRunType, 'LEGACY'>;
  goal?: string;
  instructions?: string;
  durationMinutes?: number;
  deadlineAt?: Date;
  dailyVerifiedLimit?: number;
  budgetUsd?: number;
  visionBudgetUsd?: number;
  jobIds?: string[];
  selectionPolicy?: Partial<Omit<SelectionPolicy, 'manualJobIds' | 'sourceMode'>>;
};

export type EnqueueAutopilotJobsOptions = {
  manualPriority?: boolean;
};

const EVALUATION_LEASE_MS = 4 * 60_000;
const FETCH_BATCH = 12;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function jsonObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function parsePolicy(value: unknown): SelectionPolicy {
  const raw = jsonObject(value);
  return {
    minScore: clamp(Number(raw.minScore ?? 0.78), 0, 1),
    minQuality: clamp(Number(raw.minQuality ?? 0.65), 0, 1),
    minConfidence: clamp(Number(raw.minConfidence ?? 0.65), 0, 1),
    maxLegitimacyRisk: raw.maxLegitimacyRisk === 'medium' ? 'medium' : 'low',
    manualJobIds: Array.isArray(raw.manualJobIds) ? raw.manualJobIds.filter((id): id is string => typeof id === 'string') : [],
    sourceMode: raw.sourceMode === 'SELECTED_ONLY' ? 'SELECTED_ONLY' : 'DISCOVER',
    autonomyPolicyVersion: typeof raw.autonomyPolicyVersion === 'string' ? raw.autonomyPolicyVersion : '',
    autonomyPolicyHash: typeof raw.autonomyPolicyHash === 'string' ? raw.autonomyPolicyHash : '',
  };
}

function parseStrategy(value: unknown): StrategyState | null {
  const raw = jsonObject(value);
  if (!Array.isArray(raw.queries) || !raw.cursor || typeof raw.cursor !== 'object') return null;
  return raw as unknown as StrategyState;
}

function strategyHash(
  candidateFactRefs: string,
  searchPreferences: string,
  instructions: string | null,
  plan: IntelligentSearchPlan,
): string {
  return crypto.createHash('sha256').update(JSON.stringify({
    candidateFactRefs,
    searchPreferences,
    instructions,
    plan,
  })).digest('hex');
}

async function verifiedToday(userId: string): Promise<number> {
  const { start, end } = stockholmBudgetWindow();
  return prisma.submissionIntent.count({
    where: {
      user_id: userId,
      status: 'VERIFIED',
      verified_at: { gte: start, lt: end },
    },
  });
}

export async function createAutopilotRun(user: User, input: CreateAutopilotInput = {}) {
  const runtime = runtimeConfig();
  const preferences = parsePreferences(user.preferences_json);
  const autonomyPolicy = getAutonomyPolicy(preferences);
  if (!autonomyPolicy.enabled) throw new Error('AUTONOMY_DISABLED');
  if (autonomyPolicy.paused) throw new Error('AUTONOMY_PAUSED');
  if (isGlobalPauseActive()) throw new Error('GLOBAL_PAUSE_ACTIVE');
  if (autonomyPolicy.budgets.dayUsd <= 0 || autonomyPolicy.budgets.missionUsd <= 0) {
    throw new Error('AUTONOMY_BUDGET_DISABLED');
  }
  const autonomyPolicyHash = hashAutonomyPolicy(autonomyPolicy);
  // This is derived from the version-bound policy at mission creation, never
  // from a UI toggle. REVIEW_EACH still runs the complete prepare chain; only
  // AUTONOMOUS plus an explicit FINAL_SUBMIT consent can cross the final click.
  const autoSubmit = canSubmit(autonomyPolicy, true);
  const durationMinutes = clamp(Number(input.durationMinutes ?? 60), 1, 8 * 60);
  const deadline = input.deadlineAt ?? new Date(Date.now() + durationMinutes * 60_000);
  const manualJobIds = [...new Set((input.jobIds ?? []).filter(Boolean))];
  const runType = input.runType ?? (manualJobIds.length
    ? AutopilotRunType.APPLICATION
    : AutopilotRunType.DISCOVERY);
  if (runType === AutopilotRunType.APPLICATION && manualJobIds.length === 0) {
    throw new Error('APPLICATION_JOBS_REQUIRED');
  }
  const policy: SelectionPolicy = {
    minScore: Math.max(
      autonomyPolicy.minScoreThreshold / 100,
      clamp(Number(input.selectionPolicy?.minScore ?? 0.85), 0, 1),
    ),
    minQuality: clamp(Number(input.selectionPolicy?.minQuality ?? 0.65), 0, 1),
    minConfidence: clamp(Number(input.selectionPolicy?.minConfidence ?? 0.65), 0, 1),
    maxLegitimacyRisk: input.selectionPolicy?.maxLegitimacyRisk === 'medium' ? 'medium' : 'low',
    manualJobIds,
    sourceMode: runType === AutopilotRunType.APPLICATION ? 'SELECTED_ONLY' : 'DISCOVER',
    autonomyPolicyVersion: autonomyPolicy.version,
    autonomyPolicyHash,
  };

  const created = await prisma.$transaction(async (tx) => {
    const run = await tx.autopilotRun.create({
      data: {
        user_id: user.id,
        automation_session_id: input.automationSessionId ?? null,
        run_type: runType,
        goal: input.goal?.trim() || (runType === AutopilotRunType.APPLICATION ? 'Förbered valda jobbansökningar' : 'Hitta och rangordna relevanta jobb'),
        instructions: input.instructions?.trim().slice(0, 4_000) || null,
        deadline_at: deadline,
        selection_policy: policy as unknown as Prisma.InputJsonValue,
        daily_verified_limit: clamp(
          Number(input.dailyVerifiedLimit ?? autonomyPolicy.maxDailySubmits),
          0,
          autonomyPolicy.maxDailySubmits,
        ),
        budget_usd: clamp(
          Number(input.budgetUsd ?? runtime.budgets.runUsd),
          0,
          Math.min(runtime.budgets.runUsd, runtime.budgets.dailyUsd, autonomyPolicy.budgets.dayUsd, autonomyPolicy.budgets.missionUsd),
        ),
        vision_budget_usd: clamp(
          Number(input.visionBudgetUsd ?? runtime.budgets.visionUsd),
          0,
          Math.min(runtime.budgets.visionUsd, autonomyPolicy.budgets.visionUsd),
        ),
        config_hash: runtime.configHash,
      },
    });
    const internalRun = await tx.agentRun.create({
      data: {
        user_id: user.id,
        autopilot_run_id: run.id,
        status: 'RUNNING',
        cursor_state: JSON.stringify({ phase: 'PLANNING', note: 'Autopilotuppdrag skapat' }),
        time_budget_ms: durationMinutes * 60_000,
        instructions: run.instructions,
        params_json: JSON.stringify({ durable: true, policy }),
      },
    });
    const applyRun = runType === AutopilotRunType.APPLICATION
      ? await tx.applyRun.create({
          data: {
            user_id: user.id,
            autopilot_run_id: run.id,
            status: 'RUNNING',
            mode: autoSubmit ? 'FULL_AUTOPILOT' : 'REVIEW_FIRST',
            speed_profile: 'CAUTIOUS',
            settings_json: JSON.stringify({
              source: 'application_run',
              autoSubmit,
              enginesPrepareOnly: true,
            }),
          },
        })
      : null;
    if (manualJobIds.length) {
      const owned = await tx.job.findMany({
        where: { user_id: user.id, id: { in: manualJobIds } },
        select: { id: true },
      });
      for (const job of owned) {
        await tx.evaluationTask.upsert({
          where: { autopilot_run_id_job_id_kind: { autopilot_run_id: run.id, job_id: job.id, kind: 'SCORE_JOB' } },
          update: {},
          create: {
            user_id: user.id,
            autopilot_run_id: run.id,
            job_id: job.id,
            kind: 'SCORE_JOB',
            status: EvaluationTaskStatus.QUEUED,
            phase: 'MANUAL_PRIORITY',
            next_attempt_at: new Date(),
          },
        });
      }
    }
    return { run, internalRun, applyRun };
  });

  await recordRunEvent({
    runId: created.run.id,
    type: JobEventType.WORKER_STEP,
    eventCode: 'AUTOPILOT_CREATED',
    displayText: 'Autopilotuppdrag skapat',
    payload: { goal: created.run.goal, runType, deadlineAt: deadline.toISOString(), manualJobs: manualJobIds.length },
  });
  return getAutopilotRun(created.run.id, user.id);
}

/**
 * Adds owned jobs to an existing durable run. This is the compatibility bridge
 * used by legacy buttons while the UI migrates to the single Autopilot surface.
 * Manual selections bypass the score threshold; backlog jobs are only evaluated.
 */
export async function enqueueJobsIntoAutopilotRun(
  runId: string,
  jobIds: string[],
  options: EnqueueAutopilotJobsOptions = {},
) {
  const uniqueIds = [...new Set(jobIds.filter(Boolean))];
  const run = await prisma.autopilotRun.findFirst({ where: { id: runId } });
  if (!run) return { queued: 0, run: null };
  if (run.run_type === AutopilotRunType.DISCOVERY && options.manualPriority !== false) {
    throw new Error('DISCOVERY_RUN_CANNOT_APPLY');
  }
  if (uniqueIds.length === 0) return { queued: 0, run: await getAutopilotRun(runId, run.user_id) };
  const owned = await prisma.job.findMany({
    where: { user_id: run.user_id, id: { in: uniqueIds } },
    select: { id: true },
  });
  const ownedIds = owned.map((job) => job.id);
  const policy = parsePolicy(run.selection_policy);
  if (options.manualPriority !== false) {
    policy.manualJobIds = [...new Set([...policy.manualJobIds, ...ownedIds])];
  }

  await prisma.$transaction(async (tx) => {
    if (options.manualPriority !== false) {
      await tx.autopilotRun.update({
        where: { id: run.id },
        data: { selection_policy: policy as unknown as Prisma.InputJsonValue },
      });
    }
    for (const jobId of ownedIds) {
      await tx.evaluationTask.upsert({
        where: {
          autopilot_run_id_job_id_kind: {
            autopilot_run_id: run.id,
            job_id: jobId,
            kind: 'SCORE_JOB',
          },
        },
        update: {},
        create: {
          user_id: run.user_id,
          autopilot_run_id: run.id,
          job_id: jobId,
          kind: 'SCORE_JOB',
          status: EvaluationTaskStatus.QUEUED,
          phase: options.manualPriority === false ? 'BACKLOG_QUEUED' : 'MANUAL_PRIORITY',
          next_attempt_at: new Date(),
        },
      });
    }
  });

  await recordRunEvent({
    runId: run.id,
    type: JobEventType.QUEUED,
    eventCode: options.manualPriority === false ? 'SCORING_BACKLOG_QUEUED' : 'MANUAL_JOBS_QUEUED',
    displayText: options.manualPriority === false
      ? `${ownedIds.length} jobb köade för durable poängsättning`
      : `${ownedIds.length} valda jobb lades först i kön`,
    payload: { jobIds: ownedIds, manualPriority: options.manualPriority !== false },
  });
  return { queued: ownedIds.length, run: await getAutopilotRun(run.id, run.user_id) };
}

export async function getAutopilotRun(id: string, userId: string) {
  const run = await prisma.autopilotRun.findFirst({
    where: { id, user_id: userId },
    include: {
      evaluationTasks: { orderBy: { created_at: 'asc' } },
      applyRuns: { include: { tasks: { orderBy: { created_at: 'asc' } } }, orderBy: { started_at: 'asc' } },
      searchRuns: { orderBy: { started_at: 'asc' } },
    },
  });
  if (!run) return null;
  const jobIds = [...new Set([
    ...run.evaluationTasks.map((task) => task.job_id),
    ...run.applyRuns.flatMap((applyRun) => applyRun.tasks.map((task) => task.job_id)),
  ])];
  const jobs = jobIds.length ? await prisma.job.findMany({
    where: { user_id: userId, id: { in: jobIds } },
    select: {
      id: true,
      title: true,
      company: true,
      location: true,
      score: true,
      status: true,
      source: true,
      apply_method: true,
      url: true,
      apply_target: true,
      strategy_json: true,
      created_at: true,
      updated_at: true,
    },
  }) : [];
  const jobById = new Map(jobs.map((job) => [job.id, job]));
  const [costs, assessments, shortlistEntries] = await Promise.all([
    prisma.runCost.aggregate({ where: { user_id: userId, run_id: id }, _sum: { usd: true } }),
    prisma.jobAssessment.findMany({
      where: { user_id: userId, autopilot_run_id: id },
      orderBy: { created_at: 'asc' },
    }),
    run.run_type === AutopilotRunType.DISCOVERY
      ? prisma.shortlistEntry.findMany({
          where: { user_id: userId, discovery_run_id: id },
          orderBy: { created_at: 'asc' },
        })
      : Promise.resolve([]),
  ]);
  const profileSnapshotIds = [...new Set(assessments.map((assessment) => assessment.profile_snapshot_id))];
  const profileSnapshots = profileSnapshotIds.length > 0
    ? await prisma.candidateProfileSnapshot.findMany({
        where: { user_id: userId, id: { in: profileSnapshotIds } },
        orderBy: { version: 'asc' },
      })
    : [];
  const counts = {
    evaluation: run.evaluationTasks.reduce<Record<string, number>>((acc, task) => {
      acc[task.status] = (acc[task.status] ?? 0) + 1;
      return acc;
    }, {}),
    apply: run.applyRuns.flatMap((applyRun) => applyRun.tasks).reduce<Record<string, number>>((acc, task) => {
      acc[task.status] = (acc[task.status] ?? 0) + 1;
      return acc;
    }, {}),
  };
  return {
    ...run,
    spent_usd: costs._sum.usd ?? run.spent_usd,
    counts,
    assessments,
    shortlistEntries,
    profileSnapshots,
    evaluationTasks: run.evaluationTasks.map((task) => ({ ...task, job: jobById.get(task.job_id) ?? null })),
    applyRuns: run.applyRuns.map((applyRun) => ({
      ...applyRun,
      tasks: applyRun.tasks.map((task) => ({ ...task, job: jobById.get(task.job_id) ?? null })),
    })),
  };
}

export async function actOnAutopilotRun(id: string, userId: string, action: 'PAUSE' | 'RESUME' | 'CANCEL') {
  const current = await prisma.autopilotRun.findFirst({ where: { id, user_id: userId } });
  if (!current) return null;
  const changed = await prisma.$transaction(async (tx) => {
    if (
      action === 'PAUSE'
      && [AutopilotRunStatus.PLANNING, AutopilotRunStatus.RUNNING].includes(current.status as never)
    ) {
      const claimed = await tx.autopilotRun.updateMany({
        where: {
          id,
          user_id: userId,
          status: current.status,
          cancel_epoch: current.cancel_epoch,
        },
        data: {
          status: AutopilotRunStatus.PAUSED,
          paused_reason: 'Pausad av användaren',
          cancel_epoch: { increment: 1 },
        },
      });
      if (claimed.count !== 1) return false;
      await tx.evaluationTask.updateMany({
        where: { autopilot_run_id: id, status: EvaluationTaskStatus.RUNNING },
        data: {
          status: EvaluationTaskStatus.RETRY_SCHEDULED,
          phase: 'RUN_PAUSED',
          lease_until: null,
          worker_id: null,
          next_attempt_at: null,
        },
      });
      await tx.applyTask.updateMany({
        where: {
          applyRun: { autopilot_run_id: id },
          status: {
            in: [
              ApplyTaskStatus.QUEUED,
              ApplyTaskStatus.PREPARING,
              ApplyTaskStatus.BROWSER_RUNNING,
              ApplyTaskStatus.READY_FOR_COMMIT,
              ApplyTaskStatus.RETRY_SCHEDULED,
            ],
          },
        },
        data: {
          status: ApplyTaskStatus.RETRY_SCHEDULED,
          phase: 'RUN_PAUSED',
          cancel_epoch: { increment: 1 },
          lease_until: null,
          worker_id: null,
          next_attempt_at: null,
        },
      });
      await tx.externalAgentRun.updateMany({
        where: {
          user_id: userId,
          applyTask: { applyRun: { autopilot_run_id: id } },
          status: { in: ['PENDING', 'STARTING', 'RUNNING'] },
        },
        data: { cancel_requested: true },
      });
      await tx.applyRun.updateMany({
        where: { autopilot_run_id: id, status: { not: 'COMPLETED' } },
        data: { status: 'PAUSED' },
      });
      return true;
    }
    if (action === 'RESUME' && current.status === AutopilotRunStatus.PAUSED) {
      const claimed = await tx.autopilotRun.updateMany({
        where: {
          id,
          user_id: userId,
          status: AutopilotRunStatus.PAUSED,
          cancel_epoch: current.cancel_epoch,
        },
        data: {
          status: AutopilotRunStatus.RUNNING,
          paused_reason: null,
          ended_at: null,
        },
      });
      if (claimed.count !== 1) return false;
      await tx.evaluationTask.updateMany({
        where: {
          autopilot_run_id: id,
          status: EvaluationTaskStatus.RETRY_SCHEDULED,
          phase: 'RUN_PAUSED',
        },
        data: { next_attempt_at: new Date() },
      });
      await tx.applyTask.updateMany({
        where: {
          applyRun: { autopilot_run_id: id },
          status: ApplyTaskStatus.RETRY_SCHEDULED,
          phase: 'RUN_PAUSED',
        },
        data: { next_attempt_at: new Date() },
      });
      await tx.applyRun.updateMany({
        where: { autopilot_run_id: id, status: 'PAUSED' },
        data: { status: 'RUNNING', ended_at: null },
      });
      return true;
    }
    if (
      action === 'CANCEL'
      && ![
        AutopilotRunStatus.COMPLETED,
        AutopilotRunStatus.COMPLETED_WITH_BLOCKERS,
        AutopilotRunStatus.CANCELLED,
        AutopilotRunStatus.FAILED_SYSTEM,
      ].includes(current.status as never)
    ) {
      const claimed = await tx.autopilotRun.updateMany({
        where: {
          id,
          user_id: userId,
          status: current.status,
          cancel_epoch: current.cancel_epoch,
        },
        data: {
          status: AutopilotRunStatus.CANCELLED,
          ended_at: new Date(),
          paused_reason: null,
          cancel_epoch: { increment: 1 },
        },
      });
      if (claimed.count !== 1) return false;
      await tx.evaluationTask.updateMany({
        where: {
          autopilot_run_id: id,
          status: {
            in: [
              EvaluationTaskStatus.QUEUED,
              EvaluationTaskStatus.RUNNING,
              EvaluationTaskStatus.RETRY_SCHEDULED,
            ],
          },
        },
        data: { status: EvaluationTaskStatus.SKIPPED, phase: 'RUN_CANCELLED', lease_until: null, worker_id: null },
      });
      await tx.applyTask.updateMany({
        where: {
          applyRun: { autopilot_run_id: id },
          status: {
            in: [
              ApplyTaskStatus.QUEUED,
              ApplyTaskStatus.PREPARING,
              ApplyTaskStatus.BROWSER_RUNNING,
              ApplyTaskStatus.READY_FOR_COMMIT,
              ApplyTaskStatus.RETRY_SCHEDULED,
            ],
          },
        },
        data: {
          status: ApplyTaskStatus.SKIPPED,
          phase: 'RUN_CANCELLED',
          cancel_epoch: { increment: 1 },
          lease_until: null,
          worker_id: null,
          next_attempt_at: null,
        },
      });
      await tx.externalAgentRun.updateMany({
        where: {
          user_id: userId,
          applyTask: { applyRun: { autopilot_run_id: id } },
          status: {
            in: [
              'PENDING',
              'STARTING',
              'RUNNING',
              'CREATE_UNCERTAIN',
              'UNKNOWN_EXTERNAL_STATE',
            ],
          },
        },
        data: { cancel_requested: true },
      });
      await tx.applyRun.updateMany({ where: { autopilot_run_id: id }, data: { status: 'PAUSED', ended_at: new Date() } });
      await tx.agentRun.updateMany({ where: { autopilot_run_id: id, status: { in: ['RUNNING', 'PARTIAL'] } }, data: { status: 'FAILED', ended_at: new Date() } });
      return true;
    }
    return false;
  });
  if (!changed) return getAutopilotRun(id, userId);
  await recordRunEvent({
    runId: id,
    type: JobEventType.WORKER_STEP,
    eventCode: `AUTOPILOT_${action}`,
    displayText: action === 'PAUSE' ? 'Autopilot pausad' : action === 'RESUME' ? 'Autopilot fortsätter' : 'Autopilot avslutad',
  });
  return getAutopilotRun(id, userId);
}

async function planRun(runId: string, user: User): Promise<void> {
  const run = await prisma.autopilotRun.findFirstOrThrow({ where: { id: runId, user_id: user.id } });
  const prefs = parsePreferences(user.preferences_json);
  const policy = parsePolicy(run.selection_policy);
  const base = buildDeterministicSearchPlan(prefs);
  if (run.run_type === AutopilotRunType.APPLICATION) {
    const state: StrategyState = {
      ...base,
      cursor: {
        queryIndex: 0,
        offsets: {},
        fetched: 0,
        accepted: 0,
        sourcingComplete: true,
      },
    };
    const planned = await prisma.autopilotRun.updateMany({
      where: {
        id: run.id,
        user_id: user.id,
        status: AutopilotRunStatus.PLANNING,
        cancel_epoch: run.cancel_epoch,
      },
      data: {
        status: AutopilotRunStatus.RUNNING,
        started_at: run.started_at ?? new Date(),
        strategy_json: state as unknown as Prisma.InputJsonValue,
      },
    });
    if (planned.count !== 1) throw new Error('AUTOPILOT_PLAN_LEASE_LOST');
    await recordRunEvent({
      runId: run.id,
      type: JobEventType.WORKER_STEP,
      eventCode: 'APPLICATION_QUEUE_READY',
      displayText: 'Valda jobb är redo för bedömning och dokument',
    });
    return;
  }
  const llm = await resolveLlmForUser(user);
  if (!llm) throw new Error('OPENROUTER_NOT_CONFIGURED');
  let plan: IntelligentSearchPlan = base;
  await syncCandidateMemory(user);
  const candidateFacts = await externalModelCandidateSnapshot(user.id);
  const candidateFactRefs = candidateFacts
    .map((fact) => `[FACT ${fact.sourceId}] ${fact.canonicalKey}: ${fact.value}`)
    .join('\n');
  const outcomeSummary = await buildOutcomeSummary(user.id);
  const searchPreferences = [externalPreferenceSummary(prefs), outcomeSummary]
    .filter(Boolean)
    .join('\n\n');
  if (candidateFacts.length > 0) {
    try {
      const aiPlan = await buildAiSearchPlan(llm.search, run.id, {
        candidateFactRefs,
        searchPreferences,
        currentQueries: prefs.queries,
        exclusions: base.excludedTerms,
        instructions: run.instructions ?? undefined,
      });
      plan = mergeIntelligentSearchPlan(base, aiPlan);
    } catch (error) {
      logger.warn('Autopilot search planner used deterministic fallback:', { error: error instanceof Error ? error.message : String(error) });
    }
  }
  const state: StrategyState = {
    ...plan,
    cursor: {
      queryIndex: 0,
      offsets: {},
      fetched: 0,
      accepted: 0,
      sourcingComplete: policy.sourceMode === 'SELECTED_ONLY',
    },
  };
  const planned = await prisma.autopilotRun.updateMany({
    where: {
      id: run.id,
      user_id: user.id,
      status: AutopilotRunStatus.PLANNING,
      cancel_epoch: run.cancel_epoch,
    },
    data: {
      status: AutopilotRunStatus.RUNNING,
      started_at: run.started_at ?? new Date(),
      strategy_hash: strategyHash(candidateFactRefs, searchPreferences, run.instructions, plan),
      strategy_json: state as unknown as Prisma.InputJsonValue,
    },
  });
  if (planned.count !== 1) throw new Error('AUTOPILOT_PLAN_LEASE_LOST');
  await recordRunEvent({
    runId: run.id,
    type: JobEventType.WORKER_STEP,
    eventCode: 'SEARCH_STRATEGY_READY',
    displayText: `Sökstrategi klar med ${plan.queries.length} sökspår`,
    payload: { queries: plan.queries, rationale: plan.rationale },
  });
}

async function sourceNextBatch(runId: string, user: User): Promise<number> {
  const run = await prisma.autopilotRun.findFirstOrThrow({ where: { id: runId, user_id: user.id } });
  const strategy = parseStrategy(run.strategy_json);
  if (!strategy || strategy.cursor.sourcingComplete) return 0;
  if (run.run_type !== AutopilotRunType.DISCOVERY && run.daily_verified_limit > 0 && await verifiedToday(user.id) >= run.daily_verified_limit) {
    strategy.cursor.sourcingComplete = true;
    await prisma.autopilotRun.update({
      where: { id: run.id },
      data: {
        strategy_json: strategy as unknown as Prisma.InputJsonValue,
        paused_reason: `Dagens gräns på ${run.daily_verified_limit} verifierade ansökningar är nådd.`,
      },
    });
    await recordRunEvent({
      runId: run.id,
      type: JobEventType.WORKER_STEP,
      eventCode: 'DAILY_VERIFIED_LIMIT_REACHED',
      displayText: `Dagens gräns på ${run.daily_verified_limit} verifierade ansökningar är nådd`,
    });
    return 0;
  }
  if (run.deadline_at && run.deadline_at.getTime() <= Date.now()) {
    strategy.cursor.sourcingComplete = true;
    await prisma.autopilotRun.update({ where: { id: run.id }, data: { strategy_json: strategy as unknown as Prisma.InputJsonValue } });
    return 0;
  }
  const queries = strategy.queries.length ? strategy.queries : ['jobb'];
  const queryIndex = strategy.cursor.queryIndex % queries.length;
  const query = queries[queryIndex];
  const offset = Number(strategy.cursor.offsets[query] ?? 0);
  const prefs = parsePreferences(user.preferences_json);
  const allow = sourceLevelFilter(prefs);
  const autonomyPolicy = getAutonomyPolicy(prefs);
  const sourceBatch = await fetchAllSources({
    userId: user.id,
    scopeId: run.id,
    query,
    limitPerSource: FETCH_BATCH,
  }, async (rawJobs) => {
    const accepted = rawJobs.filter((raw) =>
      isSourceAllowed(autonomyPolicy, raw.source) && allow(raw),
    );
    const observed: { id: string; source: string; created: boolean }[] = [];
    for (const raw of accepted) {
      const canonicalUrl = canonicalJobUrl(raw.canonicalUrl || raw.url);
      const hash = raw.contentHash || sourceContentHash(raw);
      const existing = await prisma.job.findFirst({
        where: {
          user_id: user.id,
          OR: [
            { url: canonicalUrl },
            { canonical_url: canonicalUrl },
            { content_hash: hash },
            ...(raw.externalId ? [{ source: raw.source, external_id: raw.externalId }] : []),
          ],
        },
        select: { id: true, content_hash: true },
      });
      const data = {
        title: raw.title,
        company: raw.company,
        description: raw.description,
        url: canonicalUrl,
        location: raw.location,
        apply_method: raw.applyMethod,
        apply_target: raw.applyTarget,
        source: raw.source,
        external_id: raw.externalId ?? null,
        canonical_url: canonicalUrl,
        content_hash: hash,
      };
      const job = await prisma.$transaction(async (tx) => {
        if (!existing) {
          return tx.job.create({
            data: {
              user_id: user.id,
              ...data,
              status: 'FETCHED',
            },
          });
        }
        const updated = await tx.job.update({ where: { id: existing.id }, data });
        if (existing.content_hash !== hash) {
          const stale = await tx.jobAssessment.findMany({
            where: {
              user_id: user.id,
              job_id: existing.id,
              decision: { not: 'INVALIDATED' },
            },
            select: { id: true },
          });
          if (stale.length > 0) {
            const staleIds = stale.map((assessment) => assessment.id);
            await tx.jobAssessment.updateMany({
              where: { id: { in: staleIds } },
              data: { decision: 'INVALIDATED', invalidated_at: new Date() },
            });
            await tx.shortlistEntry.updateMany({
              where: { assessment_id: { in: staleIds } },
              data: { status: 'INVALIDATED' },
            });
          }
        }
        return updated;
      });
      observed.push({ id: job.id, source: raw.source, created: !existing });
    }
    for (const job of observed) {
      await prisma.evaluationTask.upsert({
        where: { autopilot_run_id_job_id_kind: { autopilot_run_id: run.id, job_id: job.id, kind: 'SCORE_JOB' } },
        update: {},
        create: {
          user_id: user.id,
          autopilot_run_id: run.id,
          job_id: job.id,
          kind: 'SCORE_JOB',
          status: EvaluationTaskStatus.QUEUED,
          phase: 'LOCAL_FILTER_PASSED',
          next_attempt_at: new Date(),
        },
      });
    }
    return { acceptedCount: accepted.length, observed };
  });
  const rawJobs = sourceBatch.items;
  const { acceptedCount, observed } = sourceBatch.processed;
  const sourceProgressed = sourceBatch.sources.some((source) =>
    (source.attempted && source.result.health !== 'UNAVAILABLE')
      || (!source.attempted && source.result.exhausted),
  );
  // An empty result is not an error. Once every enabled source has durably
  // reached its own terminal cursor for this query, finish the fetch mission
  // instead of polling the same exhausted set until the wall-clock deadline.
  // UNAVAILABLE sources explicitly keep `exhausted: false`, so an outage never
  // gets mistaken for an empty search.
  const allSourcesExhausted = isSourceCollectionComplete(sourceBatch.sources);
  if (sourceProgressed) {
    strategy.cursor.queryIndex = (queryIndex + 1) % queries.length;
    strategy.cursor.offsets[query] = Math.min(2_000, offset + FETCH_BATCH);
  }
  strategy.cursor.fetched += rawJobs.length;
  strategy.cursor.accepted += acceptedCount;
  strategy.cursor.lastFetchAt = new Date().toISOString();
  if (allSourcesExhausted) strategy.cursor.sourcingComplete = true;
  await prisma.autopilotRun.update({
    where: { id: run.id },
    data: { strategy_json: strategy as unknown as Prisma.InputJsonValue },
  });
  await prisma.agentRun.updateMany({
    where: { autopilot_run_id: run.id, status: 'RUNNING' },
    data: { jobs_fetched: { increment: observed.filter((job) => job.created).length }, cursor_state: JSON.stringify({ phase: 'FETCH', query, offset }) },
  });
  await recordRunEvent({
    runId: run.id,
    type: JobEventType.OBSERVED,
    eventCode: 'SOURCE_BATCH_FETCHED',
    displayText: `Hämtade ${rawJobs.length} jobb för “${query}”, ${acceptedCount} gick vidare`,
    payload: {
      query,
      offset,
      fetched: rawJobs.length,
      accepted: acceptedCount,
      cursorAdvanced: sourceProgressed,
      sourcingComplete: strategy.cursor.sourcingComplete,
      sources: sourceBatch.sources.map((source) => ({
        source: source.source,
        attempted: source.attempted,
        health: source.result.health,
        exhausted: source.result.exhausted,
        errorCode: source.result.errorCode,
        retryAt: source.result.retryAt,
      })),
    },
  });
  return observed.length;
}

/** A source outage is not an empty result. This pure boundary keeps a fetch
 * mission from both spinning on successful terminal cursors and prematurely
 * completing while a circuit-breaker/source failure still needs recovery. */
export function isSourceCollectionComplete(sources: readonly SourceCollectionEntry[]): boolean {
  return sources.length === 0
    || sources.every((source) => source.result.exhausted && source.result.health !== 'UNAVAILABLE');
}

async function claimEvaluationTasks(runId: string, kind: string, limit: number, workerId: string) {
  const now = new Date();
  await prisma.evaluationTask.updateMany({
    where: { autopilot_run_id: runId, status: EvaluationTaskStatus.RUNNING, lease_until: { lt: now }, attempt_count: { lt: 3 } },
    data: { status: EvaluationTaskStatus.RETRY_SCHEDULED, phase: 'LEASE_RECOVERED', lease_until: null, worker_id: null, next_attempt_at: now },
  });
  await prisma.evaluationTask.updateMany({
    where: { autopilot_run_id: runId, status: EvaluationTaskStatus.RUNNING, lease_until: { lt: now }, attempt_count: { gte: 3 } },
    data: { status: EvaluationTaskStatus.FAILED, phase: 'LEASE_EXHAUSTED', lease_until: null, worker_id: null, last_error: 'Evaluation lease expired after three attempts' },
  });
  const candidates = await prisma.evaluationTask.findMany({
    where: {
      autopilot_run_id: runId,
      kind,
      status: { in: [EvaluationTaskStatus.QUEUED, EvaluationTaskStatus.RETRY_SCHEDULED] },
      attempt_count: { lt: 3 },
      OR: [{ next_attempt_at: null }, { next_attempt_at: { lte: now } }],
    },
    orderBy: [{ created_at: 'asc' }],
    take: limit * 2,
  });
  const claimed = [];
  for (const task of candidates) {
    if (claimed.length >= limit) break;
    const result = await prisma.evaluationTask.updateMany({
      where: { id: task.id, status: { in: [EvaluationTaskStatus.QUEUED, EvaluationTaskStatus.RETRY_SCHEDULED] }, attempt_count: { lt: 3 } },
      data: {
        status: EvaluationTaskStatus.RUNNING,
        phase: `${kind}_RUNNING`,
        worker_id: workerId,
        lease_until: new Date(Date.now() + EVALUATION_LEASE_MS),
        attempt_count: { increment: 1 },
      },
    });
    if (result.count === 1) claimed.push(await prisma.evaluationTask.findUniqueOrThrow({ where: { id: task.id } }));
  }
  return claimed;
}

type EvaluationLeaseTask = {
  id: string;
  attempt_count: number;
  max_attempts: number;
  worker_id: string | null;
  lease_until: Date | null;
};

async function claimEvaluationResult(
  tx: Prisma.TransactionClient,
  task: EvaluationLeaseTask,
  data: Prisma.EvaluationTaskUpdateManyMutationInput,
): Promise<boolean> {
  if (!task.worker_id || !task.lease_until) return false;
  const claimed = await tx.evaluationTask.updateMany({
    where: {
      id: task.id,
      status: EvaluationTaskStatus.RUNNING,
      worker_id: task.worker_id,
      attempt_count: task.attempt_count,
      lease_until: { gt: new Date() },
    },
    data,
  });
  return claimed.count === 1;
}

async function retryEvaluation(task: EvaluationLeaseTask, error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  const exhausted = task.attempt_count >= task.max_attempts;
  await prisma.evaluationTask.updateMany({
    where: {
      id: task.id,
      status: EvaluationTaskStatus.RUNNING,
      worker_id: task.worker_id,
      attempt_count: task.attempt_count,
      lease_until: { gt: new Date() },
    },
    data: exhausted ? {
      status: EvaluationTaskStatus.FAILED,
      phase: 'ATTEMPTS_EXHAUSTED',
      lease_until: null,
      worker_id: null,
      last_error: message,
    } : {
      status: EvaluationTaskStatus.RETRY_SCHEDULED,
      phase: 'RETRY_BACKOFF',
      lease_until: null,
      worker_id: null,
      next_attempt_at: new Date(Date.now() + task.attempt_count * 15_000),
      last_error: message,
    },
  });
}

function shouldSelect(policy: SelectionPolicy, jobId: string, assessment: Awaited<ReturnType<typeof scoreJobsBatch>> extends Map<string, infer T> ? T : never): boolean {
  if (policy.manualJobIds.includes(jobId)) return true;
  if (!assessment) return false;
  const riskAllowed = assessment.legitimacy_risk === 'low' || (policy.maxLegitimacyRisk === 'medium' && assessment.legitimacy_risk === 'medium');
  return assessment.score >= policy.minScore &&
    assessment.quality_score >= policy.minQuality &&
    assessment.confidence >= policy.minConfidence &&
    riskAllowed && assessment.hard_conflicts.length === 0;
}

async function evaluateScoreBatch(runId: string, user: User, workerId: string): Promise<number> {
  const tasks = await claimEvaluationTasks(runId, 'SCORE_JOB', 8, workerId);
  if (!tasks.length) return 0;
  const jobs = await prisma.job.findMany({ where: { user_id: user.id, id: { in: tasks.map((task) => task.job_id) } } });
  const llm = await resolveLlmForUser(user);
  if (!llm) {
    await Promise.all(tasks.map((task) => retryEvaluation(task, new Error('OPENROUTER_NOT_CONFIGURED'))));
    return 0;
  }
  const run = await prisma.autopilotRun.findFirstOrThrow({ where: { id: runId, user_id: user.id } });
  const policy = parsePolicy(run.selection_policy);
  try {
    await syncCandidateMemory(user);
    const profileSnapshot = await ensureActiveCandidateProfileSnapshot(user);
    const facts = await externalModelCandidateSnapshot(user.id);
    if (facts.length === 0) throw new Error('VERIFIED_CANDIDATE_FACTS_REQUIRED');
    const factPrompt = facts
      .map((fact) => `[FACT ${fact.sourceId}] ${fact.canonicalKey}: ${fact.value}`)
      .join('\n');
    const outcomeSummary = await buildOutcomeSummary(user.id);
    const scoringContext = [
      externalPreferenceSummary(parsePreferences(user.preferences_json)),
      outcomeSummary,
    ].filter(Boolean).join('\n\n');
    const assessments = await scoreJobsBatch(
      llm.score,
      jobs,
      factPrompt,
      run.id,
      scoringContext,
    );
    const jobsById = new Map(jobs.map((job) => [job.id, job]));
    for (const task of tasks) {
      const assessment = assessments.get(task.job_id);
      const job = jobsById.get(task.job_id);
      if (!assessment || !job) {
        await retryEvaluation(task, new Error(!job ? 'JOB_NOT_FOUND' : 'MODEL_OMITTED_JOB'));
        continue;
      }
      const selected = shouldSelect(policy, task.job_id, assessment);
      const jobContentHash = assessmentJobContentHash(job);
      const inputHash = jobAssessmentInputHash({
        jobContentHash,
        profileSnapshotHash: profileSnapshot.snapshot_hash,
        scorerVersion: `${PROMPTS.SCORE_V1}:${canonicalHash(outcomeSummary)}`,
      });
      const committed = await prisma.$transaction(async (tx) => {
        const ownsLease = await claimEvaluationResult(tx, task, {
          status: EvaluationTaskStatus.COMPLETED,
          phase: selected ? 'SELECTED' : 'BELOW_POLICY',
          input_hash: inputHash,
          result: assessment as unknown as Prisma.InputJsonValue,
          lease_until: null,
          worker_id: null,
          last_error: null,
        });
        if (!ownsLease) return false;
        await tx.job.update({
          where: { id: task.job_id },
          data: { score: assessment.score, status: selected ? 'RANKED' : 'SCORED', last_error: null },
        });
        const durableAssessment = await tx.jobAssessment.upsert({
          where: {
            user_id_autopilot_run_id_job_id_input_hash: {
              user_id: user.id,
              autopilot_run_id: run.id,
              job_id: task.job_id,
              input_hash: inputHash,
            },
          },
          update: {
            profile_snapshot_id: profileSnapshot.id,
            job_content_hash: jobContentHash,
            scorer_version: PROMPTS.SCORE_V1,
            assessment: assessment as unknown as Prisma.InputJsonValue,
            score: assessment.score,
            quality_score: assessment.quality_score,
            confidence: assessment.confidence,
            legitimacy_risk: assessment.legitimacy_risk,
            decision: selected ? 'SHORTLISTED' : 'REJECTED',
            invalidated_at: null,
          },
          create: {
            user_id: user.id,
            job_id: task.job_id,
            autopilot_run_id: run.id,
            profile_snapshot_id: profileSnapshot.id,
            job_content_hash: jobContentHash,
            scorer_version: PROMPTS.SCORE_V1,
            input_hash: inputHash,
            assessment: assessment as unknown as Prisma.InputJsonValue,
            score: assessment.score,
            quality_score: assessment.quality_score,
            confidence: assessment.confidence,
            legitimacy_risk: assessment.legitimacy_risk,
            decision: selected ? 'SHORTLISTED' : 'REJECTED',
          },
        });
        const staleAssessments = await tx.jobAssessment.findMany({
          where: {
            user_id: user.id,
            job_id: task.job_id,
            id: { not: durableAssessment.id },
            decision: { not: 'INVALIDATED' },
          },
          select: { id: true },
        });
        if (staleAssessments.length > 0) {
          const staleIds = staleAssessments.map((row) => row.id);
          await tx.jobAssessment.updateMany({
            where: { id: { in: staleIds } },
            data: { decision: 'INVALIDATED', invalidated_at: new Date() },
          });
          await tx.shortlistEntry.updateMany({
            where: { assessment_id: { in: staleIds } },
            data: { status: 'INVALIDATED' },
          });
        }
        if (run.run_type === AutopilotRunType.DISCOVERY) {
          if (selected) {
            await tx.shortlistEntry.upsert({
              where: {
                user_id_discovery_run_id_job_id: {
                  user_id: user.id,
                  discovery_run_id: run.id,
                  job_id: task.job_id,
                },
              },
              update: {
                assessment_id: durableAssessment.id,
                status: 'SHORTLISTED',
              },
              create: {
                user_id: user.id,
                discovery_run_id: run.id,
                job_id: task.job_id,
                assessment_id: durableAssessment.id,
                status: 'SHORTLISTED',
              },
            });
          } else {
            await tx.shortlistEntry.updateMany({
              where: { discovery_run_id: run.id, job_id: task.job_id },
              data: { status: 'REJECTED' },
            });
          }
        }
        if (selected && run.run_type !== AutopilotRunType.DISCOVERY) {
          await tx.evaluationTask.upsert({
            where: { autopilot_run_id_job_id_kind: { autopilot_run_id: run.id, job_id: task.job_id, kind: 'BUILD_STRATEGY' } },
            update: {},
            create: { autopilot_run_id: run.id, job_id: task.job_id, kind: 'BUILD_STRATEGY', status: EvaluationTaskStatus.QUEUED, phase: 'SELECTED', next_attempt_at: new Date() },
          });
        }
        return true;
      });
      if (!committed) continue;
      await recordRunEvent({
        runId: run.id,
        jobKey: task.job_id,
        taskId: task.id,
        type: JobEventType.SCORED,
        eventCode: selected ? 'JOB_SELECTED' : 'JOB_SCORED',
        displayText: selected ? `Jobb valt för ansökan (${Math.round(assessment.score * 100)} poäng)` : `Jobb poängsatt (${Math.round(assessment.score * 100)} poäng)`,
        payload: assessment as unknown as Prisma.InputJsonValue,
      });
    }
    await prisma.agentRun.updateMany({ where: { autopilot_run_id: run.id, status: 'RUNNING' }, data: { jobs_scored: { increment: assessments.size }, cursor_state: JSON.stringify({ phase: 'EVALUATE', count: assessments.size }) } });
    return assessments.size;
  } catch (error) {
    await Promise.all(tasks.map((task) => retryEvaluation(task, error)));
    await recordRunEvent({ runId, type: JobEventType.ERROR, eventCode: 'SCORE_BATCH_RETRY', displayText: 'Poängsättning återförsöks', diagnostics: { error: error instanceof Error ? error.message : String(error) } });
    return 0;
  }
}

async function evaluateStrategy(runId: string, user: User, workerId: string): Promise<number> {
  const [task] = await claimEvaluationTasks(runId, 'BUILD_STRATEGY', 1, workerId);
  if (!task) return 0;
  const job = await prisma.job.findFirst({ where: { id: task.job_id, user_id: user.id } });
  const internalRun = await prisma.agentRun.findFirst({ where: { user_id: user.id, autopilot_run_id: runId }, orderBy: { started_at: 'asc' } });
  const llm = await resolveLlmForUser(user);
  if (!job || !internalRun || !llm) {
    await retryEvaluation(task, new Error(!job ? 'JOB_NOT_FOUND' : !internalRun ? 'INTERNAL_RUN_NOT_FOUND' : 'OPENROUTER_NOT_CONFIGURED'));
    return 0;
  }
  try {
    await syncCandidateMemory(user);
    const facts = await externalModelCandidateSnapshot(user.id);
    if (facts.length === 0) throw new Error('VERIFIED_CANDIDATE_FACTS_REQUIRED');
    const factPrompt = facts
      .map((fact) => `[FACT ${fact.sourceId}] ${fact.canonicalKey}: ${fact.value}`)
      .join('\n');
    const strategy = await buildStrategy(llm.cover, job.id, job, factPrompt, internalRun.id);
    const committed = await prisma.$transaction(async (tx) => {
      const ownsLease = await claimEvaluationResult(tx, task, {
        status: EvaluationTaskStatus.COMPLETED,
        phase: 'STRATEGY_READY',
        result: strategy as unknown as Prisma.InputJsonValue,
        lease_until: null,
        worker_id: null,
        last_error: null,
      });
      if (!ownsLease) return false;
      await tx.job.update({ where: { id: job.id }, data: { strategy_json: JSON.stringify(strategy), status: 'RANKED' } });
      await tx.evaluationTask.upsert({
        where: { autopilot_run_id_job_id_kind: { autopilot_run_id: runId, job_id: job.id, kind: 'DRAFT_APPLICATION' } },
        update: {},
        create: { autopilot_run_id: runId, job_id: job.id, kind: 'DRAFT_APPLICATION', status: EvaluationTaskStatus.QUEUED, phase: 'STRATEGY_READY', next_attempt_at: new Date() },
      });
      return true;
    });
    if (!committed) return 0;
    await recordRunEvent({ runId, jobKey: job.id, taskId: task.id, type: JobEventType.STRATEGY_SET, eventCode: 'APPLICATION_STRATEGY_READY', displayText: `Ansökningsstrategi klar för ${job.title}`, payload: strategy as unknown as Prisma.InputJsonValue });
    return 1;
  } catch (error) {
    await retryEvaluation(task, error);
    return 0;
  }
}

async function queueBrowserApplication(userId: string, runId: string, job: { id: string; title: string; company: string; url: string; apply_target: string | null; apply_method: string | null }) {
  const applyRun = await prisma.applyRun.findFirstOrThrow({ where: { user_id: userId, autopilot_run_id: runId }, orderBy: { started_at: 'asc' } });
  const applyUrl = job.apply_target || job.url;
  const existing = await prisma.applyTask.findFirst({
    where: { user_id: userId, job_id: job.id, status: { in: [ApplyTaskStatus.QUEUED, ApplyTaskStatus.PREPARING, ApplyTaskStatus.BROWSER_RUNNING, ApplyTaskStatus.RETRY_SCHEDULED, ApplyTaskStatus.BLOCKED_HUMAN, ApplyTaskStatus.SUBMIT_UNVERIFIED] } },
  });
  if (existing?.status === ApplyTaskStatus.SUBMIT_UNVERIFIED) return;
  if (!existing) {
    await prisma.applyTask.create({
      data: {
        user_id: userId,
        apply_run_id: applyRun.id,
        job_id: job.id,
        status: ApplyTaskStatus.QUEUED,
        phase: 'AUTOPILOT_DRAFT_READY',
        provider: providerForApplyUrl(applyUrl),
        next_attempt_at: new Date(),
        stage_report: { jobTitle: job.title, company: job.company, applyUrl, autopilotRunId: runId },
      },
    });
  }
  await prisma.$transaction(async (tx) => {
    await tx.job.update({ where: { id: job.id }, data: { status: 'APPROVED', last_error: null } });
    const latest = await tx.application.findFirst({ where: { user_id: userId, job_id: job.id }, orderBy: { timestamp: 'desc' } });
    if (latest) await tx.application.update({ where: { id: latest.id }, data: { status: 'APPROVED' } });
    await tx.waitpoint.updateMany({ where: { user_id: userId, job_key: job.id, kind: WaitpointKind.CONFIRM_SUBMIT, status: 'OPEN' }, data: { status: 'EXPIRED' } });
  });
  await refreshApplyRunCounts(applyRun.id);
}

async function evaluateDraft(runId: string, user: User, workerId: string): Promise<number> {
  const [task] = await claimEvaluationTasks(runId, 'DRAFT_APPLICATION', 1, workerId);
  if (!task) return 0;
  const job = await prisma.job.findFirst({ where: { id: task.job_id, user_id: user.id } });
  const internalRun = await prisma.agentRun.findFirst({ where: { user_id: user.id, autopilot_run_id: runId }, orderBy: { started_at: 'asc' } });
  const llm = await resolveLlmForUser(user);
  if (!job || !internalRun || !llm) {
    await retryEvaluation(task, new Error(!job ? 'JOB_NOT_FOUND' : !internalRun ? 'INTERNAL_RUN_NOT_FOUND' : 'OPENROUTER_NOT_CONFIGURED'));
    return 0;
  }
  try {
    const run = await prisma.autopilotRun.findFirstOrThrow({ where: { id: runId, user_id: user.id } });
    if (await verifiedToday(user.id) >= run.daily_verified_limit) {
      await prisma.$transaction((tx) => claimEvaluationResult(tx, task, {
        status: EvaluationTaskStatus.SKIPPED,
        phase: 'DAILY_VERIFIED_LIMIT_REACHED',
        lease_until: null,
        worker_id: null,
        last_error: null,
      }));
      return 0;
    }
    const currentPolicy = getAutonomyPolicy(parsePreferences(user.preferences_json));
    if (
      !currentPolicy.enabled
      || currentPolicy.paused
      || hashAutonomyPolicy(currentPolicy) !== parsePolicy(run.selection_policy).autonomyPolicyHash
    ) {
      await prisma.$transaction((tx) => claimEvaluationResult(tx, task, {
        status: EvaluationTaskStatus.RETRY_SCHEDULED,
        phase: 'AUTONOMY_POLICY_CHANGED',
        lease_until: null,
        worker_id: null,
        next_attempt_at: null,
        last_error: 'Autonomy policy changed while drafting',
      }));
      return 0;
    }
    await syncCandidateMemory(user);
    const candidateSnapshot = await ensureActiveCandidateProfileSnapshot(user);
    const facts = await externalModelCandidateSnapshot(user.id);
    if (facts.length === 0) throw new Error('VERIFIED_CANDIDATE_FACTS_REQUIRED');
    const factPrompt = facts
      .map((fact) => `[FACT ${fact.sourceId}] ${fact.canonicalKey}: ${fact.value}`)
      .join('\n');
    // Rebuild even if an old strategy exists: pre-grounding strategy rows have
    // no trustworthy fact snapshot.
    const strategy = await buildStrategy(llm.cover, job.id, job, factPrompt, internalRun.id);
    const localFacts = await verifiedCandidateSnapshot(user.id);
    const currentCv = await resolveCurrentCvUpload(
      prisma,
      user,
      job,
      hashVerifiedCandidateSnapshot(localFacts),
    );
    let tailoredResume: Awaited<ReturnType<typeof buildGroundedResume>> | null = null;
    if (currentCv?.source !== 'TAILORED_CV') {
      tailoredResume = await buildGroundedResume(
        user,
        job,
        llm.cover,
        internalRun.id,
      );
    }
    const grounded = await generateGroundedCoverLetter({
      user,
      job,
      cfg: llm.cover,
      strategy,
      runId: internalRun.id,
    });
    const coverLetter = grounded.text;
    const critiqueWithProvenance = {
      score: 1,
      issues: [],
      revised_letter: null,
      groundingStatus: 'VERIFIED_FACT_MAPPING_COMPLETE',
      provenance: grounded.provenance,
    };
    const latest = await prisma.application.findFirst({ where: { user_id: user.id, job_id: job.id }, orderBy: { timestamp: 'desc' } });
    const committed = await prisma.$transaction(async (tx) => {
      const ownsLease = await claimEvaluationResult(tx, task, {
        status: EvaluationTaskStatus.COMPLETED,
        phase: 'DRAFT_READY',
        result: {
          critique: critiqueWithProvenance,
          letterLength: coverLetter.length,
        },
        lease_until: null,
        worker_id: null,
        last_error: null,
      });
      if (!ownsLease) return false;
      if (tailoredResume) {
        await persistGroundedResumeArtifact(
          tx,
          user.id,
          job,
          tailoredResume,
        );
        await tx.applicationArtifactAudit.upsert({
          where: {
            user_id_job_id_kind_content_hash: {
              user_id: user.id,
              job_id: job.id,
              kind: 'TAILORED_CV',
              content_hash: tailoredResume.provenance.documentHash,
            },
          },
          create: {
            user_id: user.id,
            job_id: job.id,
            kind: 'TAILORED_CV',
            content_hash: tailoredResume.provenance.documentHash,
            job_content_hash: tailoredResume.provenance.jobContentHash,
            profile_snapshot_id: candidateSnapshot.id,
            model: tailoredResume.provenance.model,
            prompt_version: tailoredResume.provenance.promptVersion,
            claim_to_fact: tailoredResume.provenance.claimToFact as unknown as Prisma.InputJsonValue,
            content: renderGroundedResumeText(tailoredResume),
          },
          update: {},
        });
      }
      await tx.applicationArtifactAudit.upsert({
        where: {
          user_id_job_id_kind_content_hash: {
            user_id: user.id,
            job_id: job.id,
            kind: 'COVER_LETTER',
            content_hash: grounded.provenance.documentHash,
          },
        },
        create: {
          user_id: user.id,
          job_id: job.id,
          kind: 'COVER_LETTER',
          content_hash: grounded.provenance.documentHash,
          job_content_hash: grounded.provenance.jobContentHash,
          profile_snapshot_id: candidateSnapshot.id,
          model: grounded.provenance.model,
          prompt_version: grounded.provenance.promptVersion,
          claim_to_fact: grounded.provenance.claimToFact as unknown as Prisma.InputJsonValue,
          content: coverLetter,
        },
        update: {},
      });
      if (latest) {
        await tx.application.update({ where: { id: latest.id }, data: { cover_letter: coverLetter, critique_json: JSON.stringify(critiqueWithProvenance), status: 'DRAFTED' } });
      } else {
        await tx.application.create({ data: { user_id: user.id, job_id: job.id, cover_letter: coverLetter, critique_json: JSON.stringify(critiqueWithProvenance), status: 'DRAFTED' } });
      }
      await tx.job.update({ where: { id: job.id }, data: { status: 'DRAFTED' } });
      return true;
    });
    if (!committed) return 0;
    const applyRun = await prisma.applyRun.findFirstOrThrow({
      where: { user_id: user.id, autopilot_run_id: runId },
      orderBy: { started_at: 'asc' },
    });
    const applySettings = (() => {
      try {
        return JSON.parse(applyRun.settings_json || '{}') as Record<string, unknown>;
      } catch {
        return {};
      }
    })();
    if (job.apply_method === 'FORM' || job.apply_method === 'EXTERNAL') {
      // REVIEW_FIRST means the deterministic browser executor fills and
      // prepares the portal, then parks at the final commit boundary. It must
      // not leave a drafted application stranded in the durable queue.
      await queueBrowserApplication(user.id, runId, job);
      await prisma.evaluationTask.updateMany({
        where: { id: task.id, status: EvaluationTaskStatus.COMPLETED },
        data: { phase: applySettings.autoSubmit === true ? 'APPLICATION_QUEUED' : 'APPLICATION_PREPARE_QUEUED' },
      });
    } else if (applySettings.autoSubmit !== true) {
      await prisma.evaluationTask.updateMany({
        where: { id: task.id, status: EvaluationTaskStatus.COMPLETED },
        data: { phase: 'APPLICATION_READY_FOR_REVIEW' },
      });
    } else {
      const email = await executeAutonomousEmailApplication({
        user,
        job,
        autopilotRunId: runId,
        applyRunId: applyRun.id,
      });
      await prisma.evaluationTask.updateMany({
        where: { id: task.id, status: EvaluationTaskStatus.COMPLETED },
        data: {
          phase: email.status === 'VERIFIED'
            ? 'EMAIL_APPLIED_VERIFIED'
            : email.status === 'BLOCKED'
              ? 'EMAIL_BLOCKED'
              : 'EMAIL_SENT_AWAITING_CONFIRMATION',
          result: {
            critique: critiqueWithProvenance,
            letterLength: coverLetter.length,
            email,
          },
        },
      });
    }
    await prisma.agentRun.updateMany({ where: { autopilot_run_id: runId, status: 'RUNNING' }, data: { jobs_ranked: { increment: 1 }, cursor_state: JSON.stringify({ phase: 'DRAFT', jobId: job.id }) } });
    await recordRunEvent({
      runId,
      jobKey: job.id,
      taskId: task.id,
      type: JobEventType.DRAFTED,
      eventCode: 'APPLICATION_DRAFT_READY',
      displayText: job.apply_method === 'FORM' || job.apply_method === 'EXTERNAL'
        ? applySettings.autoSubmit === true
          ? `Ansökan klar och köad för ${job.title}`
          : `Ansökan klar för säker browserförberedelse: ${job.title}`
        : `Ansökningsdokument klara för granskning: ${job.title}`,
      payload: {
        critiqueScore: critiqueWithProvenance.score,
        applyMethod: job.apply_method,
        prepareOnly: applySettings.autoSubmit !== true,
      },
    });
    return 1;
  } catch (error) {
    await retryEvaluation(task, error);
    return 0;
  }
}

async function finalizeRunIfDone(runId: string): Promise<boolean> {
  const run = await prisma.autopilotRun.findUniqueOrThrow({ where: { id: runId } });
  const strategy = parseStrategy(run.strategy_json);
  const sourcingDone = Boolean(strategy?.cursor.sourcingComplete) || Boolean(run.deadline_at && run.deadline_at.getTime() <= Date.now());
  if (!sourcingDone) return false;
  const [pendingEvaluation, pendingApply, blockedApply, unverifiedApply] = await Promise.all([
    prisma.evaluationTask.count({ where: { autopilot_run_id: runId, status: { in: [EvaluationTaskStatus.QUEUED, EvaluationTaskStatus.RUNNING, EvaluationTaskStatus.RETRY_SCHEDULED] } } }),
    prisma.applyTask.count({ where: { applyRun: { autopilot_run_id: runId }, status: { in: [ApplyTaskStatus.QUEUED, ApplyTaskStatus.PREPARING, ApplyTaskStatus.BROWSER_RUNNING, ApplyTaskStatus.RETRY_SCHEDULED] } } }),
    prisma.applyTask.count({ where: { applyRun: { autopilot_run_id: runId }, status: ApplyTaskStatus.BLOCKED_HUMAN } }),
    prisma.applyTask.count({ where: { applyRun: { autopilot_run_id: runId }, status: ApplyTaskStatus.SUBMIT_UNVERIFIED } }),
  ]);
  if (pendingEvaluation || pendingApply) return false;
  if (blockedApply > 0) {
    const reason = `${blockedApply} jobb väntar på CAPTCHA, BankID, 2FA eller sann information`;
    const completed = await prisma.autopilotRun.updateMany({
      where: {
        id: runId,
        status: { in: [AutopilotRunStatus.PLANNING, AutopilotRunStatus.RUNNING] },
        cancel_epoch: run.cancel_epoch,
      },
      data: {
        status: AutopilotRunStatus.COMPLETED_WITH_BLOCKERS,
        paused_reason: reason,
        ended_at: new Date(),
      },
    });
    if (completed.count === 1) {
      await prisma.agentRun.updateMany({
        where: { autopilot_run_id: runId, status: { in: ['RUNNING', 'PARTIAL'] } },
        data: { status: 'COMPLETED', ended_at: new Date() },
      });
      await recordRunEvent({
        runId,
        type: JobEventType.WAITPOINT_CREATED,
        eventCode: 'AUTOPILOT_COMPLETED_WITH_BLOCKERS',
        displayText: reason,
        payload: { blocked: blockedApply },
      });
    }
    return completed.count === 1;
  }
  // A submit may already have happened. Keep the assignment alive for the
  // portal/Gmail verifier, but never put the browser task back in the apply queue.
  if (unverifiedApply > 0) {
    const reason = `Verifierar ${unverifiedApply} osäker${unverifiedApply === 1 ? '' : 'a'} submit utan att klicka igen`;
    if (run.paused_reason !== reason) {
      await prisma.autopilotRun.update({ where: { id: runId }, data: { paused_reason: reason } });
      await recordRunEvent({
        runId,
        type: JobEventType.WORKER_STEP,
        eventCode: 'SUBMISSION_VERIFICATION_PENDING',
        displayText: reason,
        payload: { unverified: unverifiedApply },
      });
    }
    return false;
  }
  const completed = await prisma.$transaction(async (tx) => {
    const claimed = await tx.autopilotRun.updateMany({
      where: {
        id: runId,
        status: { in: [AutopilotRunStatus.PLANNING, AutopilotRunStatus.RUNNING] },
        cancel_epoch: run.cancel_epoch,
      },
      data: { status: AutopilotRunStatus.COMPLETED, ended_at: new Date(), paused_reason: null },
    });
    if (claimed.count !== 1) return false;
    await tx.agentRun.updateMany({ where: { autopilot_run_id: runId, status: { in: ['RUNNING', 'PARTIAL'] } }, data: { status: 'COMPLETED', ended_at: new Date() } });
    return true;
  });
  if (!completed) return false;
  await recordRunEvent({ runId, type: JobEventType.WORKER_STEP, eventCode: 'AUTOPILOT_COMPLETED', displayText: 'Autopilotuppdraget är slutfört' });
  return true;
}

export async function advanceAutopilotRun(runId: string, workerId = 'autopilot-worker') {
  const run = await prisma.autopilotRun.findUnique({ where: { id: runId } });
  if (!run || ![AutopilotRunStatus.PLANNING, AutopilotRunStatus.RUNNING].includes(run.status as never)) return { advanced: false, reason: 'not_running' };
  const user = await prisma.user.findUniqueOrThrow({ where: { id: run.user_id } });
  const preferences = parsePreferences(user.preferences_json);
  const autonomyPolicy = getAutonomyPolicy(preferences);
  const storedPolicy = parsePolicy(run.selection_policy);
  const currentPolicyHash = hashAutonomyPolicy(autonomyPolicy);
  const policyBlockReason = !autonomyPolicy.enabled
    ? 'AUTONOMY_DISABLED'
    : autonomyPolicy.paused
      ? 'AUTONOMY_PAUSED'
      : autonomyPolicy.budgets.dayUsd <= 0 || autonomyPolicy.budgets.missionUsd <= 0
        ? 'AUTONOMY_BUDGET_DISABLED'
        : storedPolicy.autonomyPolicyVersion !== autonomyPolicy.version
          ? 'AUTONOMY_POLICY_VERSION_CHANGED'
          : storedPolicy.autonomyPolicyHash !== currentPolicyHash
            ? 'AUTONOMY_POLICY_CHANGED'
            : null;
  if (policyBlockReason) {
    await actOnAutopilotRun(run.id, user.id, 'PAUSE');
    await prisma.autopilotRun.updateMany({
      where: { id: run.id, user_id: user.id, status: AutopilotRunStatus.PAUSED },
      data: { paused_reason: policyBlockReason },
    });
    return { advanced: false, reason: policyBlockReason };
  }
  try {
    if (run.status === AutopilotRunStatus.PLANNING) await planRun(run.id, user);
    const fresh = await prisma.autopilotRun.findUniqueOrThrow({ where: { id: run.id } });
    if (fresh.status !== AutopilotRunStatus.RUNNING) return { advanced: false, reason: fresh.status };
    const sourced = fresh.run_type === AutopilotRunType.APPLICATION
      ? 0
      : await sourceNextBatch(run.id, user);
    const scored = await evaluateScoreBatch(run.id, user, workerId);
    const preparesApplications = fresh.run_type !== AutopilotRunType.DISCOVERY;
    const strategized = preparesApplications ? await evaluateStrategy(run.id, user, workerId) : 0;
    const drafted = preparesApplications ? await evaluateDraft(run.id, user, workerId) : 0;
    const completed = await finalizeRunIfDone(run.id);
    return { advanced: true, sourced, scored, strategized, drafted, completed };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await prisma.autopilotRun.update({ where: { id: run.id }, data: { paused_reason: message } });
    await recordRunEvent({ runId: run.id, type: JobEventType.ERROR, eventCode: 'AUTOPILOT_TICK_ERROR', displayText: 'Autopilot återförsöker efter ett systemfel', diagnostics: { error: message } });
    return { advanced: false, reason: message };
  }
}

export async function advanceAllAutopilotRuns(workerId = 'autopilot-worker', limit = 3) {
  const runs = await runAsOperator(() => prisma.autopilotRun.findMany({
    where: { status: { in: [AutopilotRunStatus.PLANNING, AutopilotRunStatus.RUNNING] } },
    orderBy: [{ created_at: 'asc' }],
    take: clamp(limit, 1, 10),
    select: { id: true, user_id: true },
  }));
  const results = [];
  for (const run of runs) {
    results.push(await runWithTenant(run.user_id, () => advanceAutopilotRun(run.id, workerId)));
  }
  return { runs: results.length, results };
}
