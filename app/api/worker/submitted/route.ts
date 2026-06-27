import { NextResponse } from 'next/server';
import { setOperator } from '@/lib/tenant';
import { prisma } from '@/lib/db';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { confirmSubmitted } from '@/lib/apply/submission';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** The worker clicked submit. Finalize the intent (VERIFIED) and mark applied. */
export async function POST(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;
  setOperator(); // trusted worker: operate across users (unscoped)

  let body: { jobKey?: string; externalRef?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }
  if (!body.jobKey) {
    return NextResponse.json({ success: false, error: 'Missing jobKey' }, { status: 400 });
  }

  try {
    await confirmSubmitted(body.jobKey, body.externalRef);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to confirm submission';
    console.error('worker/submitted failed:', error);
    return NextResponse.json({ success: false, error: message }, { status: 500 });
  }

  // Mark applied (idempotent, status-guarded) + the latest application.
  await prisma.$transaction(async (tx) => {
    await tx.job.updateMany({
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
  });

  return NextResponse.json({ success: true });
}
