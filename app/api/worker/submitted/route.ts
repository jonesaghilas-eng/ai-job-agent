import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { withJobOwner } from '@/lib/worker-scope';
import { confirmSubmitted } from '@/lib/apply/submission';
import { sendAppliedConfirmation } from '@/lib/apply/notify-applied';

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
      await confirmSubmitted(body.jobKey!, body.externalRef);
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
      });

      // Email the user a confirmation from their own Gmail — one per application,
      // only on the genuine first transition to APPLIED (no duplicates on retries).
      if (newlyApplied) {
        const job = await prisma.job.findUnique({ where: { id: body.jobKey }, select: { title: true, company: true, user_id: true } });
        if (job) {
          const owner = await prisma.user.findUnique({
            where: { id: job.user_id },
            select: { gmail_refresh_token: true, gmail_email: true, email: true, name: true },
          });
          if (owner) {
            await sendAppliedConfirmation(owner, { title: job.title, company: job.company }, { method: 'formulär', url: body.externalRef });
          }
        }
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
