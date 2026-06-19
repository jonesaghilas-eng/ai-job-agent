import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getCurrentUser } from '@/lib/auth';
import { buildApplyPlan } from '@/lib/apply';
import { sendViaResend } from '@/lib/apply/email';

async function loadJob(jobId: string) {
  return prisma.job.findUnique({
    where: { id: jobId },
    include: { applications: { orderBy: { timestamp: 'desc' }, take: 1 } },
  });
}

/** Returns the application plan (email package + mailto, or a URL) for a job. */
export async function GET(req: Request) {
  const user = await getCurrentUser();
  const jobId = new URL(req.url).searchParams.get('jobId');
  if (!jobId) {
    return NextResponse.json({ success: false, error: 'Missing jobId' }, { status: 400 });
  }
  const job = await loadJob(jobId);
  if (!job) {
    return NextResponse.json({ success: false, error: 'Job not found' }, { status: 404 });
  }
  const plan = buildApplyPlan({
    job,
    applicantName: user.name,
    coverLetter: job.applications[0]?.cover_letter ?? '',
  });
  return NextResponse.json({ success: true, plan });
}

/** Auto-sends the application email via Resend (when configured) and marks applied. */
export async function POST(req: Request) {
  const user = await getCurrentUser();
  let body: { jobId?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }
  if (!body.jobId) {
    return NextResponse.json({ success: false, error: 'Missing jobId' }, { status: 400 });
  }

  const job = await loadJob(body.jobId);
  if (!job) {
    return NextResponse.json({ success: false, error: 'Job not found' }, { status: 404 });
  }

  const application = job.applications[0];
  const plan = buildApplyPlan({
    job,
    applicantName: user.name,
    coverLetter: application?.cover_letter ?? '',
  });

  if (plan.method !== 'EMAIL') {
    return NextResponse.json({ success: false, error: 'This job is not an email application' }, { status: 400 });
  }
  if (!plan.canAutoSend) {
    return NextResponse.json(
      { success: false, error: 'Auto-send not configured; use the email draft instead.' },
      { status: 400 },
    );
  }

  try {
    await sendViaResend(plan.email);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return NextResponse.json({ success: false, error: message }, { status: 502 });
  }

  // Mark applied atomically: guard the job transition and update both rows in one
  // transaction so we never leave the job/application statuses inconsistent.
  await prisma.$transaction(async (tx) => {
    await tx.job.updateMany({
      where: { id: job.id, status: { notIn: ['APPLIED', 'REJECTED'] } },
      data: { status: 'APPLIED' },
    });
    if (application) {
      await tx.application.update({ where: { id: application.id }, data: { status: 'SUBMITTED' } });
    }
  });

  return NextResponse.json({ success: true, sent: true });
}
