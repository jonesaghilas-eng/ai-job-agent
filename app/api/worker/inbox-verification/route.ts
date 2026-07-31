import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { withJobOwner } from '@/lib/worker-scope';
import { findInboxVerification } from '@/lib/apply/gmail-verification';
import { GmailSendError } from '@/lib/apply/gmail';
import { logger } from '@/lib/logger';
import { gmailCredentialFor } from '@/lib/gmail-credentials';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;

  let body: { jobKey?: string; provider?: string | null; applyUrl?: string | null; expectedEmail?: string | null; createdAfter?: string | null };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }
  if (!body.jobKey) return NextResponse.json({ success: false, error: 'Missing jobKey' }, { status: 400 });

  try {
    const result = await withJobOwner(body.jobKey, async (userId) => {
      const [user, job] = await Promise.all([
        prisma.user.findUnique({
          where: { id: userId },
          select: { id: true, google_sub: true, gmail_refresh_token: true, email: true, gmail_email: true },
        }),
        prisma.job.findUnique({
          where: { id: body.jobKey },
          select: { title: true, company: true, apply_target: true, url: true },
        }),
      ]);
      if (!user || !(await gmailCredentialFor(user))) {
        return { found: false as const, reason: 'gmail_not_connected' };
      }
      return await findInboxVerification(user, {
        provider: body.provider,
        company: job?.company,
        jobTitle: job?.title,
        applyUrl: body.applyUrl ?? job?.apply_target ?? job?.url,
        expectedEmail: body.expectedEmail ?? user.gmail_email ?? user.email,
        createdAfter: body.createdAfter,
      });
    });
    if (result === null) return NextResponse.json({ success: false, error: 'Unknown jobKey' }, { status: 404 });
    return NextResponse.json({ success: true, verification: result });
  } catch (error) {
    if (error instanceof GmailSendError) {
      return NextResponse.json({ success: true, verification: { found: false, reason: error.reason, detail: error.message } });
    }
    const message = error instanceof Error ? error.message : 'Inbox verification failed';
    logger.error('worker/inbox-verification failed:', { error: error instanceof Error ? error.message : String(error) });
    return NextResponse.json({ success: false, error: message }, { status: 500 });
  }
}
