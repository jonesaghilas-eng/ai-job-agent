import { NextResponse } from 'next/server';
import { runAsOperator, runWithTenant } from '@/lib/tenant';
import { prisma } from '@/lib/db';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { mapFormFields, type FormField } from '@/lib/forms';
import { ensurePortalAccountCredentials } from '@/lib/apply-account';
import { logger } from '@/lib/logger';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/** Map a page's form fields to grounded answers. Keys + CV stay server-side. */
export async function POST(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;

  let body: {
    jobKey?: string;
    applyTaskId?: string;
    attemptCount?: number;
    workerId?: string;
    cancelEpoch?: number;
    browserLeaseId?: string;
    browserFenceToken?: string;
    browserLeaseGeneration?: number;
    fields?: FormField[];
    page?: { provider?: string; url?: string; step?: number };
  };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }
  if (
    !body.jobKey ||
    !body.applyTaskId ||
    !Number.isInteger(body.attemptCount) ||
    (body.attemptCount ?? 0) < 1 ||
    !body.workerId ||
    req.headers.get('x-worker-id') !== body.workerId ||
    !Number.isInteger(body.cancelEpoch) ||
    (body.cancelEpoch ?? -1) < 0 ||
    !body.browserLeaseId ||
    !body.browserFenceToken ||
    !Number.isInteger(body.browserLeaseGeneration) ||
    (body.browserLeaseGeneration ?? 0) < 1 ||
    !Array.isArray(body.fields)
  ) {
    return NextResponse.json({
      success: false,
      error: 'Require exact task, worker, cancellation and browser-fence binding plus fields[]',
    }, { status: 400 });
  }

  // The worker has no user session; resolve the job's owner (cross-user) and run
  // the mapping scoped to that user so their CV/key/profile load correctly.
  const job = await runAsOperator(async () => await prisma.job.findUnique({ where: { id: body.jobKey } }));
  if (!job) return NextResponse.json({ success: false, error: 'Job not found' }, { status: 404 });
  const user = await runAsOperator(async () => await prisma.user.findUnique({ where: { id: job.user_id } }));
  if (!user) return NextResponse.json({ success: false, error: 'Job owner not found' }, { status: 404 });

  try {
    const [boundTask, browserLease] = await runAsOperator(async () =>
      await Promise.all([
        prisma.applyTask.findFirst({
        where: {
          id: body.applyTaskId!,
          job_id: job.id,
          user_id: job.user_id,
          attempt_count: body.attemptCount!,
          cancel_epoch: body.cancelEpoch!,
          status: 'BROWSER_RUNNING',
          lease_until: { gt: new Date() },
          worker_id: body.workerId!,
        },
        select: { apply_run_id: true },
        }),
        prisma.browserLease.findFirst({
          where: {
            id: body.browserLeaseId!,
            user_id: job.user_id,
            owner_task_id: body.applyTaskId!,
            fence_token: body.browserFenceToken!,
            generation: body.browserLeaseGeneration!,
            status: 'ACTIVE',
            lease_until: { gt: new Date() },
          },
          select: { id: true },
        }),
      ]),
    );
    if (!boundTask || !browserLease) {
      return NextResponse.json({
        success: false,
        error: 'Task/attempt/browser fence is stale or not actively leased',
      }, { status: 409 });
    }
    const result = await runWithTenant(job.user_id, async () => {
      const portalCredentials = await ensurePortalAccountCredentials(user, job.apply_target ?? job.url).catch(() => null);
      const applyAccountPassword = portalCredentials?.password ?? null;
      return mapFormFields(user, job, body.fields!, body.page, { applyAccountPassword }, boundTask.apply_run_id);
    });
    return NextResponse.json({ success: true, ...result });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to map fields';
    const status = message.includes('API key') ? 400 : 500;
    if (status === 500) logger.error('map-fields failed:', { error: error instanceof Error ? error.message : String(error) });
    return NextResponse.json({ success: false, error: message }, { status });
  }
}
