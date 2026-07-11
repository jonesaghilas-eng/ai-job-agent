import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { runAsOperator, setOperator } from '@/lib/tenant';
import { parsePreferences } from '@/lib/preferences';
import { ensureApplyAccountCredentials } from '@/lib/apply-account';
import { ApplyTaskStatus } from '@/lib/apply/run';
import { resolveLlmForUser } from '@/lib/ai-tasks';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const LEASE_MS = 15 * 60 * 1000;
const MAX_ATTEMPTS = 5;

export async function GET(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;
  setOperator();

  const now = new Date();
  const workerId = req.headers.get('x-worker-id') || 'railway-worker';
  const limit = Math.min(
    Math.max(Number(new URL(req.url).searchParams.get('limit') ?? '10'), 1),
    10,
  );

  await runAsOperator(async () => {
    // The desktop runtime has exactly one local worker. After an app/worker
    // restart, a lease owned by the previous PID is an orphan immediately; do
    // not wait 15 minutes while a second task starts beside it.
    if (process.env.NEXUS_LOCAL_MODE === 'true') {
      await prisma.applyTask.updateMany({
        where: {
          status: ApplyTaskStatus.BROWSER_RUNNING,
          worker_id: { not: workerId },
        },
        data: {
          status: ApplyTaskStatus.RETRY_SCHEDULED,
          phase: 'LOCAL_WORKER_RESTART_RETRY',
          lease_until: null,
          worker_id: null,
          next_attempt_at: now,
        },
      });
    }
    // A BROWSER_RUNNING task with a NULL lease is orphaned (lease expired mid-run,
    // the update route re-set BROWSER_RUNNING without re-arming the lease, then the
    // worker died) — sweep those too once they're a lease window old, or they hang forever.
    const stale = await prisma.applyTask.findMany({
      where: {
        status: ApplyTaskStatus.BROWSER_RUNNING,
        OR: [
          { lease_until: { lt: now } },
          {
            lease_until: null,
            updated_at: { lt: new Date(now.getTime() - LEASE_MS) },
          },
        ],
      },
      select: { id: true, attempt_count: true },
      take: 50,
    });
    await Promise.all(
      stale.map((task) =>
        prisma.applyTask.update({
          where: { id: task.id },
          data:
            task.attempt_count >= MAX_ATTEMPTS
              ? {
                  status: ApplyTaskStatus.FAILED,
                  phase: 'LEASE_EXPIRED',
                  lease_until: null,
                  worker_id: null,
                  last_error: 'Worker lease expired after max attempts',
                }
              : {
                  status: ApplyTaskStatus.RETRY_SCHEDULED,
                  phase: 'LEASE_EXPIRED_RETRY',
                  lease_until: null,
                  worker_id: null,
                  next_attempt_at: now,
                },
        }),
      ),
    );
  });

  const tasks = await prisma.applyTask.findMany({
    where: {
      status: { in: [ApplyTaskStatus.QUEUED, ApplyTaskStatus.RETRY_SCHEDULED] },
      OR: [{ next_attempt_at: null }, { next_attempt_at: { lte: now } }],
      attempt_count: { lt: MAX_ATTEMPTS },
    },
    orderBy: [{ updated_at: 'asc' }],
    take: 30,
  });
  const taskJobs = await prisma.job.findMany({
    where: { id: { in: [...new Set(tasks.map((task) => task.job_id))] } },
    select: {
      id: true,
      status: true,
      apply_method: true,
      apply_target: true,
      url: true,
      company: true,
    },
  });
  const taskJobById = new Map(taskJobs.map((job) => [job.id, job]));

  // Portals (by company) the owner must connect a session for — skip their sibling
  // jobs instead of grinding the same login/CAPTCHA wall, and keep flowing to others.
  const taskOwners = await prisma.user.findMany({
    where: { id: { in: [...new Set(tasks.map((t) => t.user_id).filter((x): x is string => Boolean(x)))] } },
    select: { id: true, preferences_json: true },
  });
  const sessionNeededByUser = new Map(
    taskOwners.map((u) => [u.id, new Set(parsePreferences(u.preferences_json).apply_session_needed.map((c) => c.toLowerCase()))]),
  );

  const claimed: typeof tasks = [];
  const active = await prisma.applyTask.findMany({
    where: {
      status: ApplyTaskStatus.BROWSER_RUNNING,
      lease_until: { gt: now },
    },
    select: { provider: true, user_id: true },
  });
  const usedProviders = new Set(active.map((task) => task.provider || 'Generic'));
  const usedUsers = new Set(active.map((task) => task.user_id).filter(Boolean));
  for (const task of tasks) {
    if (claimed.length >= limit) break;
    const taskJob = taskJobById.get(task.job_id);
    // Portal needs a session the user hasn't connected → don't run the browser and
    // hit the same wall; park it (BLOCKED_HUMAN) and move on to applyable jobs.
    const company = (taskJob?.company ?? '').toLowerCase();
    if (company && task.user_id && sessionNeededByUser.get(task.user_id)?.has(company)) {
      await prisma.applyTask.update({
        where: { id: task.id },
        data: { status: ApplyTaskStatus.BLOCKED_HUMAN, phase: 'PORTAL_SESSION_NEEDED', lease_until: null, worker_id: null, next_attempt_at: null, last_error: 'Väntar på att du kopplar din inloggning för den här portalen' },
      }).catch(() => {});
      continue;
    }
    // SUBMIT_UNVERIFIED jobs are also non-claimable: a submit was clicked without
    // confirmation, so an automatic re-run risks a duplicate application. A human
    // force-resume resets the job to APPROVED first, which re-enables claiming.
    const hasRunnableTarget =
      taskJob?.apply_method &&
      ['FORM', 'EXTERNAL'].includes(taskJob.apply_method) &&
      Boolean(taskJob.apply_target || taskJob.url);
    if (
      !taskJob ||
      ['APPLIED', 'REJECTED', 'DISCARDED', 'SUBMIT_UNVERIFIED'].includes(
        taskJob.status,
      ) ||
      !hasRunnableTarget
    ) {
      const parkStatus =
        taskJob?.status === 'APPLIED'
          ? ApplyTaskStatus.SUBMITTED_VERIFIED
          : taskJob?.status === 'SUBMIT_UNVERIFIED'
            ? ApplyTaskStatus.SUBMIT_UNVERIFIED
            : ApplyTaskStatus.SKIPPED;
      await prisma.applyTask
        .update({
          where: { id: task.id },
          data: {
            status: parkStatus,
            phase:
              taskJob?.status === 'APPLIED'
                ? 'JOB_ALREADY_APPLIED'
                : taskJob?.status === 'SUBMIT_UNVERIFIED'
                  ? 'JOB_SUBMIT_UNVERIFIED_PARKED'
                  : !taskJob
                    ? 'JOB_NOT_FOUND'
                    : !taskJob.apply_method ||
                        !['FORM', 'EXTERNAL'].includes(taskJob.apply_method)
                      ? 'JOB_APPLY_METHOD_NOT_BROWSER_RUNNABLE'
                      : 'JOB_APPLY_URL_MISSING',
            lease_until: null,
            worker_id: null,
            next_attempt_at: null,
            last_error: !taskJob
              ? 'Job row was not found for apply task'
              : !hasRunnableTarget
                ? 'Apply task is not browser-runnable: missing FORM/EXTERNAL method or application URL'
                : null,
          },
        })
        .catch(() => {});
      continue;
    }
    const provider = task.provider || 'Generic';
    if (usedProviders.has(provider)) continue;
    if (task.user_id && usedUsers.has(task.user_id)) continue;
    const updated = await prisma.applyTask.updateMany({
      where: {
        id: task.id,
        status: {
          in: [ApplyTaskStatus.QUEUED, ApplyTaskStatus.RETRY_SCHEDULED],
        },
        attempt_count: { lt: MAX_ATTEMPTS },
      },
      data: {
        status: ApplyTaskStatus.BROWSER_RUNNING,
        phase: 'CLAIMED',
        worker_id: workerId,
        lease_until: new Date(Date.now() + LEASE_MS),
        // A task parked with LOCAL_WORKER_RESTART_RETRY never got to actually run
        // its attempt — it was orphaned by an app/worker restart, which happens
        // often on this dev machine. Charging that against MAX_ATTEMPTS burns the
        // retry budget on an infra artifact instead of a real failure. Only
        // phases that reflect an actual execution outcome consume the budget.
        ...(task.phase === 'LOCAL_WORKER_RESTART_RETRY' ? {} : { attempt_count: { increment: 1 } }),
      },
    });
    if (updated.count === 1) {
      usedProviders.add(provider);
      if (task.user_id) usedUsers.add(task.user_id);
      const fresh = await prisma.applyTask.findUnique({
        where: { id: task.id },
      });
      if (fresh) claimed.push(fresh);
    }
  }

  const jobs = await prisma.job.findMany({
    where: {
      id: { in: claimed.map((t) => t.job_id) },
      apply_method: { in: ['FORM', 'EXTERNAL'] },
      OR: [{ apply_target: { not: null } }, { url: { not: '' } }],
    },
    select: {
      id: true,
      title: true,
      company: true,
      apply_target: true,
      url: true,
      user_id: true,
    },
  });
  const returnedJobIds = new Set(jobs.map((job) => job.id));
  const claimedWithoutJob = claimed.filter(
    (task) => !returnedJobIds.has(task.job_id),
  );
  if (claimedWithoutJob.length > 0) {
    await prisma.applyTask
      .updateMany({
        where: { id: { in: claimedWithoutJob.map((task) => task.id) } },
        data: {
          status: ApplyTaskStatus.SKIPPED,
          phase: 'CLAIMED_JOB_FILTERED_OUT',
          lease_until: null,
          worker_id: null,
          next_attempt_at: null,
          last_error:
            'Claimed task had no runnable browser job after filtering',
        },
      })
      .catch(() => {});
  }
  const resolvedAnswers = await prisma.waitpoint.findMany({
    where: {
      job_key: { in: jobs.map((j) => j.id) },
      status: 'RESOLVED',
      kind: 'ANSWER_QUESTION',
    },
    orderBy: { resolved_at: 'desc' },
    select: { job_key: true, resolution: true },
    take: 100,
  });
  const transientAnswersByJob = new Map<string, Record<string, string>>();
  for (const wp of resolvedAnswers) {
    if (transientAnswersByJob.has(wp.job_key)) continue;
    const resolution =
      wp.resolution && typeof wp.resolution === 'object'
        ? (wp.resolution as Record<string, unknown>)
        : {};
    const answers = Array.isArray(resolution.answers) ? resolution.answers : [];
    const values: Record<string, string> = {};
    for (const item of answers) {
      if (!item || typeof item !== 'object') continue;
      const answer = item as {
        label?: unknown;
        value?: unknown;
        transient?: unknown;
      };
      if (
        answer.transient !== true ||
        typeof answer.label !== 'string' ||
        typeof answer.value !== 'string'
      )
        continue;
      const key = answer.label
        .toLowerCase()
        .replace(/[^a-z0-9åäö]+/g, '_')
        .replace(/^_|_$/g, '')
        .slice(0, 60);
      if (key && answer.value.trim()) values[key] = answer.value.trim();
    }
    if (Object.keys(values).length > 0)
      transientAnswersByJob.set(wp.job_key, values);
  }
  const jobById = new Map(jobs.map((job) => [job.id, job]));
  const owners = await prisma.user.findMany({
    where: { id: { in: [...new Set(jobs.map((j) => j.user_id))] } },
    select: {
      id: true,
      name: true,
      preferences_json: true,
      email: true,
      gmail_email: true,
      default_provider: true,
      default_model: true,
      premium_model: true,
    },
  });
  const prefsEntries = await Promise.all(
    owners.map(async (u) => {
      const p = parsePreferences(u.preferences_json);
      const credentials = await ensureApplyAccountCredentials(u).catch(
        () => null,
      );
      // Hand the worker the user's own DeepSeek key so the local DOM-assist runs on
      // their model (no secret on the worker). Only DeepSeek keys drive that layer.
      let stagehandLlm: {
        apiKey: string;
        baseUrl: string;
        model: string;
        provider: string;
      } | null = null;
      try {
        const llm = await resolveLlmForUser(
          u as Parameters<typeof resolveLlmForUser>[0],
        );
        if (llm && llm.score.provider === 'alibaba' && llm.score.apiKey) {
          stagehandLlm = {
            apiKey: llm.score.apiKey,
            baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
            model: llm.score.model.replace('alibaba/', ''),
            provider: 'alibaba',
          };
        } else if (llm && llm.score.provider === 'deepseek' && llm.score.apiKey) {
          stagehandLlm = {
            apiKey: llm.score.apiKey,
            baseUrl: 'https://api.deepseek.com/v1',
            model: 'deepseek-chat',
            provider: 'deepseek',
          };
        } else if (llm && llm.score.provider === 'google' && llm.score.apiKey) {
          stagehandLlm = {
            apiKey: llm.score.apiKey,
            baseUrl: '',
            model: llm.score.model,
            provider: 'google',
          };
        } else if (llm && llm.score.provider === 'openrouter' && llm.score.apiKey) {
          stagehandLlm = {
            apiKey: llm.score.apiKey,
            baseUrl: 'https://openrouter.ai/api/v1',
            model: llm.score.model,
            provider: 'openrouter',
          };
        }
      } catch {
        stagehandLlm = null;
      }
      return [
        u.id,
        {
          contextId: p.browserbase_context_id || null,
          autoSubmit: true,
          browserHealth: p.browser_health,
          applyProfile: {
            ...p.apply_profile,
            languages: p.languages.join(', '),
          },
          engineStats: p.apply_engine_stats,
          stagehandLlm,
          applyAccount: {
            name: u.name || null,
            email:
              credentials?.email ||
              p.apply_account_email ||
              u.gmail_email ||
              u.email ||
              null,
            phone: p.apply_phone || null,
            password: credentials?.password ?? null,
            autoCreate: credentials?.autoCreate ?? p.apply_account_auto_create,
          },
        },
      ] as const;
    }),
  );
  const prefsByUser = new Map(prefsEntries);

  const queue = claimed
    .map((task) => {
      const job = jobById.get(task.job_id);
      if (!job) return null;
      const prefs = prefsByUser.get(job.user_id);
      return {
        applyTaskId: task.id,
        applyRunId: task.apply_run_id,
        attemptCount: task.attempt_count,
        phase: task.phase,
        userId: job.user_id,
        jobKey: job.id,
        applyUrl: job.apply_target ?? job.url,
        title: job.title,
        company: job.company,
        contextId: prefs?.contextId ?? null,
        autoSubmit: true,
        readyToSubmit: true,
        browserHealth: prefs?.browserHealth ?? [],
        applyProfile: prefs?.applyProfile ?? {},
        transientAnswers: transientAnswersByJob.get(job.id) ?? {},
        engineStats: prefs?.engineStats ?? {},
        skyvernLastRunAt: null,
        stagehandLlm: prefs?.stagehandLlm ?? null,
        applyAccount: prefs?.applyAccount ?? {
          email: null,
          password: null,
          autoCreate: false,
        },
      };
    })
    .filter(Boolean);

  return NextResponse.json({ success: true, queue });
}
