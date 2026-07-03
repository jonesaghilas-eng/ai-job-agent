import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { withJobOwner } from '@/lib/worker-scope';
import { confirmSubmittedFromExternal } from '@/lib/apply/submission';
import { ApplyTaskStatus, refreshApplyRunCounts } from '@/lib/apply/run';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** The worker clicked submit. Finalize the intent (VERIFIED) and mark applied. */
export async function POST(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;

  let body: { jobKey?: string; externalRef?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }
  if (!body.jobKey) {
    return NextResponse.json({ success: false, error: 'Missing jobKey' }, { status: 400 });
  }

  // Scope everything to the job's owner so the verified intent + status writes are
  // attributed correctly (the worker has no user session of its own).
  let out: boolean | null;
  try {
    out = await withJobOwner(body.jobKey, async () => {
      // Worker-verified portal confirmation IS external truth. If the agent path
      // never pre-claimed an intent, create it here instead of throwing away a
      // verified submission ("No submission intent to confirm" dropped real sends).
      await confirmSubmittedFromExternal(body.jobKey!, body.externalRef);
      // Mark applied (idempotent, status-guarded) + the latest application.
      const newlyApplied = await prisma.$transaction(async (tx) => {
        const upd = await tx.job.updateMany({
          where: { id: body.jobKey, status: { notIn: ['APPLIED', 'REJECTED'] } },
          data: { status: 'APPLIED' },
        });
        const application = await tx.application.findFirst({
          where: { job_id: body.jobKey },
          orderBy: { timestamp: 'desc' },
        });
        if (application) {
          await tx.application.update({ where: { id: application.id }, data: { status: 'SUBMITTED' } });
        }
        return upd.count > 0;
      }, { timeout: 20_000, maxWait: 10_000 });
      const tasks = await prisma.applyTask.findMany({
        where: { job_id: body.jobKey, status: { notIn: [ApplyTaskStatus.SUBMITTED_VERIFIED, ApplyTaskStatus.SKIPPED] } },
        select: { id: true, apply_run_id: true },
      });
      if (tasks.length > 0) {
        await prisma.applyTask.updateMany({
          where: { id: { in: tasks.map((task) => task.id) } },
          data: {
            status: ApplyTaskStatus.SUBMITTED_VERIFIED,
            phase: 'SUBMITTED_VERIFIED',
            lease_until: null,
            worker_id: null,
            next_attempt_at: null,
            last_error: null,
          },
        });
        await Promise.all([...new Set(tasks.map((task) => task.apply_run_id))].map((runId) => refreshApplyRunCounts(runId)));
      }

      if (newlyApplied) {
        const job = await prisma.job.findUnique({ where: { id: body.jobKey }, select: { title: true, company: true } });
        if (job) console.log(`confirmed submitted: ${job.title} @ ${job.company}`);
      }
      return true;
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to confirm submission';
    console.error('worker/submitted failed:', error);
    return NextResponse.json({ success: false, error: message }, { status: 500 });
  }
  if (out === null) return NextResponse.json({ success: false, error: 'Unknown jobKey' }, { status: 404 });

  return NextResponse.json({ success: true });
}
