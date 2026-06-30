import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { withUser } from '@/lib/with-tenant';
import { buildApplyPlan } from '@/lib/apply';
import { autoApplyEmail } from '@/lib/apply/auto';
import { cvAttachment } from '@/lib/cv';

async function loadJob(jobId: string) {
  return prisma.job.findUnique({
    where: { id: jobId },
    include: { applications: { orderBy: { timestamp: 'desc' }, take: 1 } },
  });
}

/** Returns the application plan (email package + mailto, or a URL) for a job. */
export async function GET(req: Request) {
  const jobId = new URL(req.url).searchParams.get('jobId');
  if (!jobId) {
    return NextResponse.json({ success: false, error: 'Missing jobId' }, { status: 400 });
  }
  return withUser(async (user) => {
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
  });
}

/**
 * Send the application — explicit, consent-based (the user clicked "send"). Routes
 * through autoApplyEmail, which prefers the user's connected Gmail and falls back
 * to Resend, via the two-phase boundary (no duplicate sends), then marks applied.
 */
export async function POST(req: Request) {
  let body: { jobId?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }
  if (!body.jobId) {
    return NextResponse.json({ success: false, error: 'Missing jobId' }, { status: 400 });
  }

  try {
    return await withUser(async (user) => {
      const result = await autoApplyEmail(user, body.jobId!);
      if (result.applied) return NextResponse.json({ success: true, sent: true });

      const map: Record<string, [string, number]> = {
        not_found: ['Job not found', 404],
        not_email: ['This job is not an email application', 400],
        not_configured: ['Connect your Gmail (on Kör agenten) to send from the platform, or use the email draft.', 400],
        gmail_api_disabled: ['Gmail API är inte aktiverat i Google Cloud-projektet. Aktivera Gmail API och försök igen om några minuter.', 400],
        gmail_permission_denied: ['Gmail saknar behörighet att skicka. Koppla Gmail igen och godkänn skicka-behörighet.', 400],
        needs_verification: ['A previous send for this job is unconfirmed — verify it before resending to avoid a duplicate.', 409],
      };
      const [msg, status] = map[result.reason] ?? ['Send failed', 500];
      return NextResponse.json({ success: false, error: msg, reason: result.reason }, { status });
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return NextResponse.json({ success: false, error: message }, { status: 502 });
  }
}
