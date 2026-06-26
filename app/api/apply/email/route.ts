import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getCurrentUser } from '@/lib/auth';
import { buildApplyPlan } from '@/lib/apply';
import { sendViaResend } from '@/lib/apply/email';
import { cvAttachment } from '@/lib/cv';
import { submitWithBoundary } from '@/lib/apply/submission';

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
    cvAttachment: cvAttachment(user),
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
    cvAttachment: cvAttachment(user),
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

  // Send through the two-phase boundary so a crash between the external send and
  // our DB write can't produce a duplicate application. Email has no cheap
  // idempotent check, so we pass no verifier: a crashed IN_FLIGHT becomes
  // NEEDS_VERIFICATION (human confirms) rather than a blind re-send.
  let outcome;
  try {
    outcome = await submitWithBoundary({
      jobKey: job.id,
      mode: 'API_AUTO',
      perform: async () => ({ externalRef: (await sendViaResend(plan.email)).id }),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return NextResponse.json({ success: false, error: message }, { status: 502 });
  }

  if (outcome.status === 'NEEDS_VERIFICATION') {
    return NextResponse.json(
      {
        success: false,
        status: outcome.status,
        error:
          'A previous send for this job is unconfirmed. Verify whether it already went out before resending — Nexus will not auto-resend and risk a duplicate application.',
      },
      { status: 409 },
    );
  }

  // VERIFIED or ALREADY_VERIFIED → mark applied atomically. We run this for the
  // ALREADY_VERIFIED case too: if a prior call sent the email (intent VERIFIED)
  // but crashed before marking the job, a retry must still finish the projection.
  // The transaction is idempotent (status-guarded updateMany), so it's safe.
  await prisma.$transaction(async (tx) => {
    await tx.job.updateMany({
      where: { id: job.id, status: { notIn: ['APPLIED', 'REJECTED'] } },
      data: { status: 'APPLIED' },
    });
    if (application) {
      await tx.application.update({ where: { id: application.id }, data: { status: 'SUBMITTED' } });
    }
  });

  return NextResponse.json({ success: true, sent: outcome.status === 'VERIFIED', already: outcome.status === 'ALREADY_VERIFIED' });
}
