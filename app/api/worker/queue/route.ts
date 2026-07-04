import { NextResponse } from 'next/server';
import { setOperator } from '@/lib/tenant';
import { prisma } from '@/lib/db';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { parsePreferences } from '@/lib/preferences';
import { ensureApplyAccountCredentials } from '@/lib/apply-account';
import { resolveLlmForUser } from '@/lib/ai-tasks';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Jobs ready for browser-assisted apply: explicitly approved, on-site
 * form/external target, and not already in progress. Drafted jobs stay drafts
 * until the user selects them from Applications.
 */
export async function GET(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;
  setOperator(); // trusted worker: operate across users (unscoped)

  const candidates = await prisma.job.findMany({
    where: {
      status: 'APPROVED',
      apply_method: { in: ['FORM', 'EXTERNAL'] },
      OR: [{ apply_target: { not: null } }, { url: { not: '' } }],
    },
    // Fetch a wider window before waitpoint/error filtering. Taking only the
    // top 10 first meant a handful of parked or previously failed high-score
    // jobs could make the worker see an empty queue even when runnable jobs
    // existed just below them.
    take: 100,
    orderBy: { score: 'desc' },
    select: {
      id: true,
      title: true,
      company: true,
      apply_target: true,
      url: true,
      user_id: true,
    },
  });

  const ids = candidates.map((c) => c.id);
  // Waitpoint-aware queueing so the worker never blocks waiting on the user:
  //  - any OPEN waitpoint (confirm / captcha / question) → the job is parked,
  //    awaiting the user; skip it for now.
  //  - a RESOLVED CONFIRM_SUBMIT waitpoint → the user confirmed; return the job
  //    with readyToSubmit so the worker re-fills and submits it immediately.
  //  - a worker ERROR event pauses only until a newer QUEUED/WAITPOINT_RESOLVED
  //    event exists. That lets a fixed worker or a manual "retry" recover old
  //    stuck jobs instead of making one transient bug permanent.
  const [waitpoints, recoveryEvents, existingTasks] = await Promise.all([
    prisma.waitpoint.findMany({
      where: { job_key: { in: ids } },
      select: { job_key: true, status: true, kind: true },
    }),
    prisma.jobEvent.findMany({
      where: {
        type: { in: ['ERROR', 'QUEUED', 'WAITPOINT_RESOLVED'] },
        job_key: { in: ids },
      },
      orderBy: { occurred_at: 'desc' },
      select: { job_key: true, type: true, source: true },
    }),
    prisma.applyTask.findMany({
      where: {
        job_id: { in: ids },
        status: {
          in: [
            'QUEUED',
            'PREPARING',
            'BROWSER_RUNNING',
            'RETRY_SCHEDULED',
            'BLOCKED_HUMAN',
            'FAILED',
            'SUBMIT_UNVERIFIED',
          ],
        },
      },
      select: { job_id: true },
    }),
  ]);
  const parked = new Set(
    waitpoints.filter((w) => w.status === 'OPEN').map((w) => w.job_key),
  );
  const taskManaged = new Set(existingTasks.map((task) => task.job_id));
  const confirmed = new Set(
    waitpoints
      .filter((w) => w.status === 'RESOLVED' && w.kind === 'CONFIRM_SUBMIT')
      .map((w) => w.job_key),
  );
  const latestRecoveryEvent = new Map<
    string,
    { type: string; source: string | null }
  >();
  for (const event of recoveryEvents) {
    if (!latestRecoveryEvent.has(event.job_key))
      latestRecoveryEvent.set(event.job_key, event);
  }
  const failedSet = new Set(
    [...latestRecoveryEvent.entries()]
      .filter(
        ([, event]) => event.type === 'ERROR' && event.source === 'worker',
      )
      .map(([jobKey]) => jobKey),
  );
  const ready = candidates
    .filter((c) => !failedSet.has(c.id) && !parked.has(c.id) && !taskManaged.has(c.id))
    .slice(0, 10);

  // Resolve each job owner's persistent apply-browser context so the worker drives
  // THAT user's logged-in browser. (User isn't a tenant model — safe under operator.)
  const owners = await prisma.user.findMany({
    where: { id: { in: [...new Set(ready.map((c) => c.user_id))] } },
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
      // Same LLM/profile plumbing as apply-tasks/claim — jobs served through THIS
      // legacy route must not silently lose the Stagehand layer or profile facts.
      let stagehandLlm: {
        apiKey: string;
        baseUrl: string;
        model: string;
      } | null = null;
      try {
        const llm = await resolveLlmForUser(
          u as Parameters<typeof resolveLlmForUser>[0],
        );
        if (llm && llm.score.provider === 'deepseek' && llm.score.apiKey) {
          stagehandLlm = {
            apiKey: llm.score.apiKey,
            baseUrl: 'https://api.deepseek.com/v1',
            model: 'deepseek-chat',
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
          applyProfile: p.apply_profile,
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

  const queue = ready.map((c) => ({
    userId: c.user_id,
    jobKey: c.id,
    applyUrl: c.apply_target ?? c.url,
    title: c.title,
    company: c.company,
    contextId: prefsByUser.get(c.user_id)?.contextId ?? null,
    autoSubmit: true,
    browserHealth: prefsByUser.get(c.user_id)?.browserHealth ?? [],
    applyProfile: prefsByUser.get(c.user_id)?.applyProfile ?? {},
    stagehandLlm: prefsByUser.get(c.user_id)?.stagehandLlm ?? null,
    applyAccount: prefsByUser.get(c.user_id)?.applyAccount ?? {
      email: null,
      password: null,
      autoCreate: false,
    },
    readyToSubmit: confirmed.has(c.id),
  }));

  return NextResponse.json({ success: true, queue });
}
