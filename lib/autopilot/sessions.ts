import { createHash } from 'node:crypto';
import type { Prisma, User } from '@prisma/client';
import { prisma } from '@/lib/db';
import { getAutonomyPolicy, policyHash } from '@/lib/autonomy/policy';
import { parsePreferences } from '@/lib/preferences';
import { ensureActiveCandidateProfileSnapshot } from '@/lib/assessment-snapshots';
import { isGlobalPauseActive } from '@/lib/runtime-pause';
import { getProfileReadiness } from '@/lib/readiness';
import { runAsOperator } from '@/lib/tenant';
import { actOnAutopilotRun, AutopilotRunType, createAutopilotRun } from './service';

export type AutomationSessionMode = 'FETCH' | 'APPLY';

const TERMINAL_RUNS = new Set(['COMPLETED', 'COMPLETED_WITH_BLOCKERS', 'CANCELLED', 'FAILED_SYSTEM']);

function boundedDuration(value: number | undefined): number {
  const duration = Number(value ?? 60);
  return Math.min(480, Math.max(1, Number.isFinite(duration) ? Math.round(duration) : 60));
}

function durableId(userId: string, idempotencyKey: string): string {
  return createHash('sha256').update(`automation-session:${userId}:${idempotencyKey}`).digest('hex');
}

export async function createAutomationSession(args: {
  user: User;
  mode: AutomationSessionMode;
  durationMinutes?: number;
  goal?: string;
  instructions?: string;
  idempotencyKey: string;
}) {
  const id = durableId(args.user.id, args.idempotencyKey);
  const existing = await prisma.automationSession.findUnique({ where: { id } });
  if (existing) return getAutomationSession(existing.id, args.user.id);

  const active = await prisma.automationSession.findFirst({
    where: { user_id: args.user.id, status: { in: ['CREATED', 'RUNNING', 'PAUSED', 'INTERRUPTED'] } },
    orderBy: { created_at: 'desc' },
  });
  if (active) throw new Error('AUTOMATION_SESSION_ALREADY_ACTIVE');

  const preferences = parsePreferences(args.user.preferences_json);
  const policy = getAutonomyPolicy(preferences);
  if (!policy.enabled) throw new Error('AUTONOMY_DISABLED');
  if (policy.paused) throw new Error('AUTONOMY_PAUSED');
  if (isGlobalPauseActive()) throw new Error('GLOBAL_PAUSE_ACTIVE');
  if (policy.budgets.dayUsd <= 0 || policy.budgets.missionUsd <= 0) throw new Error('AUTONOMY_BUDGET_DISABLED');
  const readiness = await getProfileReadiness(args.user);
  if (args.mode === 'FETCH' && !readiness.capabilities.fetchReady) throw new Error('PROFILE_FETCH_NOT_READY');
  if (args.mode === 'APPLY' && !readiness.capabilities.applyPrepareReady) throw new Error('PROFILE_APPLY_NOT_READY');
  const profile = await ensureActiveCandidateProfileSnapshot(args.user);
  const durationMinutes = boundedDuration(args.durationMinutes);
  const deadline = new Date(Date.now() + durationMinutes * 60_000);
  const session = await prisma.automationSession.create({
    data: {
      id,
      user_id: args.user.id,
      mode: args.mode,
      status: 'CREATED',
      duration_minutes: durationMinutes,
      deadline_at: deadline,
      policy_hash: policyHash(policy),
      profile_snapshot_id: profile.id,
      daily_verified_limit: policy.maxDailySubmits,
      budget_usd: policy.budgets.missionUsd,
      vision_budget_usd: policy.budgets.visionUsd,
      capabilities: {
        submitMode: policy.mode,
        consents: policy.consents,
        engineOrder: policy.engineOrder,
        sourceAllowList: policy.sourceAllowList,
        sourceBlockList: policy.sourceBlockList,
      } as Prisma.InputJsonValue,
    },
  });

  try {
    if (args.mode === 'FETCH') {
      await createAutopilotRun(args.user, {
        automationSessionId: session.id,
        runType: AutopilotRunType.DISCOVERY,
        goal: args.goal || 'Hitta och rangordna relevanta jobb',
        instructions: args.instructions,
        deadlineAt: deadline,
      });
    } else {
      await startApplicationChild(session.id, args.user, deadline, args.goal, args.instructions);
    }
    await prisma.automationSession.update({
      where: { id: session.id },
      data: { status: 'RUNNING', started_at: new Date() },
    });
  } catch (error) {
    await prisma.automationSession.update({
      where: { id: session.id },
      data: { status: 'FAILED', ended_at: new Date() },
    });
    throw error;
  }
  return getAutomationSession(session.id, args.user.id);
}

async function startApplicationChild(
  sessionId: string,
  user: User,
  deadline: Date,
  goal?: string,
  instructions?: string,
) {
  const queue = await prisma.applicationQueueItem.findMany({
    where: { user_id: user.id, status: 'QUEUED', application_run_id: null },
    orderBy: [{ position: 'asc' }, { added_at: 'asc' }],
  });
  if (queue.length === 0) throw new Error('APPLICATION_QUEUE_EMPTY');
  const run = await createAutopilotRun(user, {
    automationSessionId: sessionId,
    runType: AutopilotRunType.APPLICATION,
    goal: goal || 'Förbered och slutför ansökningskön',
    instructions,
    deadlineAt: deadline,
    jobIds: queue.map((item) => item.job_id),
  });
  await prisma.applicationQueueItem.updateMany({
    where: { id: { in: queue.map((item) => item.id) }, user_id: user.id, status: 'QUEUED', application_run_id: null },
    data: { application_run_id: run?.id ?? null, status: 'PREPARING' },
  });
  return run;
}

export async function getAutomationSession(id: string, userId: string) {
  const session = await prisma.automationSession.findFirst({ where: { id, user_id: userId } });
  if (!session) return null;
  const runs = await prisma.autopilotRun.findMany({
    where: { user_id: userId, automation_session_id: id },
    orderBy: { created_at: 'asc' },
  });
  return { ...session, runs };
}

export async function listAutomationSessions(userId: string, limit = 20) {
  const sessions = await prisma.automationSession.findMany({
    where: { user_id: userId },
    orderBy: { created_at: 'desc' },
    take: Math.min(100, Math.max(1, limit)),
  });
  const runRows = sessions.length
    ? await prisma.autopilotRun.findMany({
        where: { user_id: userId, automation_session_id: { in: sessions.map((session) => session.id) } },
        orderBy: { created_at: 'asc' },
      })
    : [];
  return sessions.map((session) => ({
    ...session,
    runs: runRows.filter((run) => run.automation_session_id === session.id),
  }));
}

export async function actOnAutomationSession(
  id: string,
  userId: string,
  action: 'PAUSE' | 'RESUME' | 'CANCEL',
) {
  const session = await prisma.automationSession.findFirst({ where: { id, user_id: userId } });
  if (!session) return null;
  const runs = await prisma.autopilotRun.findMany({ where: { user_id: userId, automation_session_id: id } });
  for (const run of runs) {
    if (!TERMINAL_RUNS.has(run.status)) await actOnAutopilotRun(run.id, userId, action);
  }
  const status = action === 'PAUSE' ? 'PAUSED' : action === 'RESUME' ? 'RUNNING' : 'CANCELLED';
  await prisma.automationSession.updateMany({
    where: { id, user_id: userId, status: { notIn: ['COMPLETED', 'COMPLETED_WITH_BLOCKERS', 'CANCELLED', 'FAILED'] } },
    data: {
      status,
      ...(action === 'CANCEL' ? { cancel_epoch: { increment: 1 }, ended_at: new Date() } : {}),
    },
  });
  return getAutomationSession(id, userId);
}

async function syncQueueFromApplicationRun(userId: string, runId: string) {
  const applyRun = await prisma.applyRun.findFirst({
    where: { user_id: userId, autopilot_run_id: runId },
    include: { tasks: true },
  });
  if (!applyRun) return;
  for (const task of applyRun.tasks) {
    const status = task.status === 'SUBMITTED_VERIFIED' ? 'VERIFIED'
      : task.status === 'SUBMIT_UNVERIFIED' ? 'POSSIBLY_COMMITTED'
        : task.status === 'BLOCKED_HUMAN' ? 'BLOCKED_HUMAN'
          : ['FAILED', 'CLOSED', 'DISCARDED'].includes(task.status) ? 'FAILED'
            : ['READY_FOR_COMMIT', 'APPLICATION_READY_FOR_REVIEW'].includes(task.status) ? 'READY_FOR_COMMIT'
              : 'PREPARING';
    await prisma.applicationQueueItem.updateMany({
      where: { user_id: userId, job_id: task.job_id, application_run_id: runId },
      data: { status },
    });
  }
}

export async function advanceAutomationSessions(limit = 10) {
  return runAsOperator(async () => {
    const sessions = await prisma.automationSession.findMany({
      where: { status: 'RUNNING' },
      orderBy: { created_at: 'asc' },
      take: Math.min(20, Math.max(1, limit)),
    });
    const results: Array<{ id: string; status: string }> = [];
    for (const session of sessions) {
      const user = await prisma.user.findUnique({ where: { id: session.user_id } });
      if (!user) continue;
      const runs = await prisma.autopilotRun.findMany({
        where: { user_id: session.user_id, automation_session_id: session.id },
        orderBy: { created_at: 'asc' },
      });
      if (session.deadline_at.getTime() <= Date.now()) {
        for (const run of runs) if (!TERMINAL_RUNS.has(run.status)) await actOnAutopilotRun(run.id, session.user_id, 'CANCEL');
        await prisma.automationSession.update({ where: { id: session.id }, data: { status: 'COMPLETED_WITH_BLOCKERS', ended_at: new Date() } });
        results.push({ id: session.id, status: 'COMPLETED_WITH_BLOCKERS' });
        continue;
      }

      const discovery = runs.find((run) => run.run_type === AutopilotRunType.DISCOVERY);
      const application = runs.find((run) => run.run_type === AutopilotRunType.APPLICATION);
      if (application) await syncQueueFromApplicationRun(session.user_id, application.id);

      const latestRuns = application && !runs.some((run) => run.id === application?.id) ? [...runs, application] : runs;
      const expectedComplete = session.mode === 'FETCH'
        ? Boolean(discovery && TERMINAL_RUNS.has(discovery.status))
        : Boolean(application && TERMINAL_RUNS.has(application.status));
      if (expectedComplete) {
        const blockerCount = await prisma.applicationQueueItem.count({
          where: { user_id: session.user_id, application_run_id: application?.id, status: { in: ['BLOCKED_HUMAN', 'NEEDS_REVIEW', 'POSSIBLY_COMMITTED', 'FAILED'] } },
        });
        const failed = latestRuns.some((run) => run.status === 'FAILED_SYSTEM');
        const status = failed ? 'FAILED' : blockerCount > 0 ? 'COMPLETED_WITH_BLOCKERS' : 'COMPLETED';
        await prisma.automationSession.update({ where: { id: session.id }, data: { status, ended_at: new Date() } });
        results.push({ id: session.id, status });
      } else {
        results.push({ id: session.id, status: session.status });
      }
    }
    return results;
  });
}
