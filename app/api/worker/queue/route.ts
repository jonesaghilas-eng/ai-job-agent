import { NextResponse } from 'next/server';
import { type User } from '@prisma/client';
import { setOperator } from '@/lib/tenant';
import { prisma } from '@/lib/db';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { parsePreferences } from '@/lib/preferences';
import { getApplyProfile } from '@/lib/profile';
import { ensureApplyAccountCredentials, ensurePortalAccountCredentials } from '@/lib/apply-account';
import { openRouterKeychainRef } from '@/lib/openrouter';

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
      select: { job_key: true, type: true, source: true, occurred_at: true },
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
  // Errored jobs must not sit APPROVED-but-excluded forever (that idled the worker
  // with 27 jobs waiting). Bounded retry instead: re-serve after a cooldown, up to
  // MAX_APPLY_ATTEMPTS, then give up ONCE with a clear terminal event so the job is
  // tracked as done-trying rather than silently stuck.
  const MAX_APPLY_ATTEMPTS = Number(process.env.MAX_LEGACY_APPLY_ATTEMPTS ?? '4');
  const RETRY_COOLDOWN_MS = Number(process.env.LEGACY_RETRY_COOLDOWN_MS ?? String(10 * 60 * 1000));
  const now = Date.now();

  const latestRecoveryEvent = new Map<string, { type: string; source: string | null }>();
  const workerErrorCount = new Map<string, number>();
  const lastWorkerErrorAt = new Map<string, number>();
  for (const event of recoveryEvents) {
    if (!latestRecoveryEvent.has(event.job_key)) latestRecoveryEvent.set(event.job_key, event);
    if (event.type === 'ERROR' && event.source === 'worker') {
      workerErrorCount.set(event.job_key, (workerErrorCount.get(event.job_key) ?? 0) + 1);
      if (!lastWorkerErrorAt.has(event.job_key)) lastWorkerErrorAt.set(event.job_key, new Date(event.occurred_at).getTime());
    }
  }

  const excluded = new Set<string>();
  const gaveUp: string[] = [];
  for (const c of candidates) {
    const latest = latestRecoveryEvent.get(c.id);
    const latestIsWorkerError = latest?.type === 'ERROR' && latest.source === 'worker';
    if (!latestIsWorkerError) continue; // never errored, or recovered since → serve
    const errs = workerErrorCount.get(c.id) ?? 0;
    if (errs >= MAX_APPLY_ATTEMPTS) { excluded.add(c.id); gaveUp.push(c.id); continue; } // bounded give-up
    if (now - (lastWorkerErrorAt.get(c.id) ?? 0) < RETRY_COOLDOWN_MS) { excluded.add(c.id); continue; } // cooling down
    // cooldown passed & under the cap → let it retry (not excluded)
  }

  // Record a one-time terminal event for jobs that just hit the cap, so they show as
  // "gave up after N tries" instead of vanishing. Deduped: only if not already logged.
  if (gaveUp.length > 0) {
    const alreadyLogged = new Set(
      (await prisma.jobEvent.findMany({
        where: { job_key: { in: gaveUp }, type: 'ERROR' },
        select: { job_key: true, payload: true },
      })).filter((event) => {
        const payload = event.payload as Record<string, unknown> | null;
        return payload?.step === 'Gav upp efter max försök';
      }).map((e) => e.job_key),
    );
    const toLog = gaveUp.filter((id) => !alreadyLogged.has(id));
    if (toLog.length > 0) {
      await prisma.jobEvent.createMany({
        data: toLog.map((job_key) => ({
          job_key, type: 'ERROR', source: 'system',
          payload: { step: 'Gav upp efter max försök', detail: `Ansökan misslyckades ${MAX_APPLY_ATTEMPTS} gånger — behöver din åtgärd (t.ex. logga in på portalen) och en ny Ansök.` },
        })),
      }).catch(() => {});
    }
  }

  // Session-walled companies: once the worker reports a portal needs the user's
  // login (apply_session_needed), stop serving ALL of that user's jobs for that
  // company until they connect a session. Without this, the worker re-grinds an
  // unpassable login/CAPTCHA wall every poll (browser launches + agent credits).
  const ownerPrefs = await prisma.user.findMany({
    where: { id: { in: [...new Set(candidates.map((c) => c.user_id))] } },
    select: { id: true, preferences_json: true },
  });
  const sessionWalled = new Map<string, Set<string>>();
  for (const u of ownerPrefs) {
    sessionWalled.set(
      u.id,
      new Set(parsePreferences(u.preferences_json).apply_session_needed.map((c) => c.trim().toLowerCase()).filter(Boolean)),
    );
  }
  const isSessionWalled = (c: { user_id: string; company: string | null }) =>
    sessionWalled.get(c.user_id)?.has((c.company ?? '').trim().toLowerCase()) ?? false;

  const ready = candidates
    .filter((c) => !excluded.has(c.id) && !parked.has(c.id) && !taskManaged.has(c.id) && !isSessionWalled(c))
    .slice(0, 10);

  // Resolve each job owner's persistent apply-browser context so the worker drives
  // THAT user's logged-in browser. (User isn't a tenant model — safe under operator.)
  const owners = await prisma.user.findMany({
    where: { id: { in: [...new Set(ready.map((c) => c.user_id))] } },
    select: {
      id: true,
      name: true,
      email: true,
      gmail_email: true,
      cv_text: true,
      cv_filename: true,
      cv_mime: true,
      cv_file: true,
      preferences_json: true,
      default_provider: true,
      default_model: true,
      premium_model: true,
    },
  });
  const modelKeyOwners = new Set((await prisma.apiKey.findMany({
    where: {
      user_id: { in: owners.map((owner) => owner.id) },
      provider: 'openrouter',
      is_active: true,
    },
    select: { user_id: true, ciphertext: true },
  })).filter((row) => row.ciphertext === openRouterKeychainRef(row.user_id)).map((row) => row.user_id));
  const prefsEntries = await Promise.all(
    owners.map(async (u) => {
      const p = parsePreferences(u.preferences_json);
      const credentials = await ensureApplyAccountCredentials(u).catch(
        () => null,
      );
      // Source-of-truth profile: ProfileNode + User fields. apply_profile is fallback.
      const applyProfile = await getApplyProfile(u as User);
      return [
        u.id,
        {
          contextId: p.browserbase_context_id || null,
          autoSubmit: p.auto_submit === true,
          browserHealth: p.browser_health,
          applyProfile,
          modelGatewayAuthorized: modelKeyOwners.has(u.id)
            && p.external_model_consent_version === 'openrouter-redacted-v1',
          applyAccount: {
            name: u.name || null,
            email:
              credentials?.email ||
              applyProfile.email ||
              p.apply_account_email ||
              u.gmail_email ||
              u.email ||
              null,
            phone: applyProfile.phone || p.apply_phone || null,
            password: credentials?.password ?? null,
            autoCreate: credentials?.autoCreate ?? p.apply_account_auto_create,
          },
        },
      ] as const;
    }),
  );
  const prefsByUser = new Map(prefsEntries);
  const ownerById = new Map(owners.map((owner) => [owner.id, owner]));
  const portalCredentialsByJob = new Map(await Promise.all(ready.map(async (job) => {
    const owner = ownerById.get(job.user_id);
    if (!owner) return [job.id, null] as const;
    const credentials = await ensurePortalAccountCredentials(owner, job.apply_target ?? job.url).catch(() => null);
    return [job.id, credentials] as const;
  })));

  const queue = ready.map((c) => {
    const userAutoSubmit = prefsByUser.get(c.user_id)?.autoSubmit ?? false;
    const baseAccount = prefsByUser.get(c.user_id)?.applyAccount;
    const portalCredentials = portalCredentialsByJob.get(c.id);
    return {
      userId: c.user_id,
      jobKey: c.id,
      applyUrl: c.apply_target ?? c.url,
      title: c.title,
      company: c.company,
      contextId: prefsByUser.get(c.user_id)?.contextId ?? null,
      autoSubmit: userAutoSubmit,
      browserHealth: prefsByUser.get(c.user_id)?.browserHealth ?? [],
      applyProfile: prefsByUser.get(c.user_id)?.applyProfile ?? {},
      modelGatewayAuthorized: prefsByUser.get(c.user_id)?.modelGatewayAuthorized ?? false,
      applyAccount: {
        ...(baseAccount ?? { email: null, password: null, autoCreate: false }),
        email: portalCredentials?.email ?? baseAccount?.email ?? null,
        password: portalCredentials?.password ?? baseAccount?.password ?? null,
        autoCreate: portalCredentials?.autoCreate ?? baseAccount?.autoCreate ?? false,
      },
      readyToSubmit: userAutoSubmit && confirmed.has(c.id),
    };
  });

  return NextResponse.json({ success: true, queue });
}
