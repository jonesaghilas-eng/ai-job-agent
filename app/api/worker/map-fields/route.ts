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
    !Array.isArray(body.fields)
  ) {
    return NextResponse.json({
      success: false,
      error: 'Require jobKey, applyTaskId, positive attemptCount and fields[]',
    }, { status: 400 });
  }

  // The worker has no user session; resolve the job's owner (cross-user) and run
  // the mapping scoped to that user so their CV/key/profile load correctly.
  const job = await runAsOperator(async () => await prisma.job.findUnique({ where: { id: body.jobKey } }));
  if (!job) return NextResponse.json({ success: false, error: 'Job not found' }, { status: 404 });
  const user = await runAsOperator(async () => await prisma.user.findUnique({ where: { id: job.user_id } }));
  if (!user) return NextResponse.json({ success: false, error: 'Job owner not found' }, { status: 404 });

  try {
    const boundTask = await runAsOperator(async () =>
      await prisma.applyTask.findFirst({
        where: {
          id: body.applyTaskId!,
          job_id: job.id,
          user_id: job.user_id,
          attempt_count: body.attemptCount!,
          status: 'BROWSER_RUNNING',
          lease_until: { gt: new Date() },
          worker_id: { not: null },
        },
        select: { apply_run_id: true },
      }),
    );
    if (!boundTask) {
      return NextResponse.json({
        success: false,
        error: 'Task/attempt binding is stale or not actively leased',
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
