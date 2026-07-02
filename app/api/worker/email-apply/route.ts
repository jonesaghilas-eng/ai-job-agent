import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { withJobOwner } from '@/lib/worker-scope';
import { draftForJob } from '@/lib/apply/draft';
import { autoApplyEmail } from '@/lib/apply/auto';
import { recordEvent, JobEventType } from '@/lib/events';
import { ApplyTaskStatus, refreshApplyRunCounts } from '@/lib/apply/run';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 120;

function parseEmail(value: string): string | null {
  const raw = value.trim();
  const decoded = raw.startsWith('mailto:')
    ? decodeURIComponent(raw.slice('mailto:'.length).split('?')[0] ?? '')
    : raw;
  const match = decoded.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
  return match?.[0]?.toLowerCase() ?? null;
}

// Pull the most plausible application/contact email out of free text (the job ad),
// so a form dead-end can still complete via email. Prefer application-ish
// addresses; skip obvious noise (noreply, example, tracking pixels).
function discoverEmailFromText(text: string): string | null {
  const found = [...text.matchAll(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi)].map((m) => m[0].toLowerCase());
  const clean = found.filter((e) => !/(no-?reply|noreply|donotreply|example\.|@sentry|@wixpress|\.(png|jpg|gif))/i.test(e));
  if (clean.length === 0) return null;
  return clean.find((e) => /(jobb|job|ansok|ansök|apply|rekry|recruit|\bhr\b|career|karriar|karriär|kontakt|info)/i.test(e)) ?? clean[0];
}

export async function POST(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;

  let body: { jobKey?: string; email?: string; sourceUrl?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }
  if (!body.jobKey) return NextResponse.json({ success: false, error: 'Missing jobKey' }, { status: 400 });
  // Email may be passed (page-discovered) OR resolved from the job description below.
  let email = parseEmail(body.email ?? '');

  const out = await withJobOwner(body.jobKey, async (userId) => {
    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) return { success: false, error: 'User not found', httpStatus: 404 };
    const job = await prisma.job.findUnique({
      where: { id: body.jobKey! },
      include: { applications: { orderBy: { timestamp: 'desc' }, take: 1 } },
    });
    if (!job) return { success: false, error: 'Job not found', httpStatus: 404 };
    if (['APPLIED', 'REJECTED', 'DISCARDED'].includes(job.status)) {
      return { success: true, status: 'skipped', reason: 'job_already_final' };
    }

    // No email passed (or invalid)? Discover one from the job ad so a failed form
    // can still complete via email. If there's genuinely no address, report cleanly.
    if (!email) {
      email = parseEmail(job.apply_target ?? '') || discoverEmailFromText(job.description ?? '');
    }
    if (!email) {
      return { success: true, status: 'not_sent', reason: 'no_email_found' };
    }

    await prisma.job.update({
      where: { id: job.id },
      data: {
        apply_method: 'EMAIL',
        apply_target: email,
        last_error: null,
      },
    });
    if (!job.applications[0]?.cover_letter?.trim()) {
      await draftForJob(user, job.id);
    }
    const result = await autoApplyEmail(user, job.id);
    if (result.applied) {
      const tasks = await prisma.applyTask.findMany({
        where: { job_id: job.id, status: { notIn: [ApplyTaskStatus.SUBMITTED_VERIFIED, ApplyTaskStatus.SKIPPED] } },
        select: { id: true, apply_run_id: true },
      });
      if (tasks.length > 0) {
        await prisma.applyTask.updateMany({
          where: { id: { in: tasks.map((task) => task.id) } },
          data: {
            status: ApplyTaskStatus.SUBMITTED_VERIFIED,
            phase: 'EMAIL_APPLIED_FROM_BROWSER_DISCOVERY',
            last_error: null,
            lease_until: null,
            worker_id: null,
          },
        });
        await Promise.all([...new Set(tasks.map((task) => task.apply_run_id))].map((runId) => refreshApplyRunCounts(runId)));
      }
      await recordEvent({
        jobKey: job.id,
        type: JobEventType.SUBMITTED,
        payload: { method: 'EMAIL', email, sourceUrl: body.sourceUrl ?? null },
        source: 'worker-email',
      });
      return { success: true, status: 'sent' };
    }
    await recordEvent({
      jobKey: job.id,
      type: JobEventType.WORKER_STEP,
      payload: { step: 'E-postansökan kunde inte skickas automatiskt', detail: result.reason },
      source: 'worker-email',
    });
    return { success: true, status: 'not_sent', reason: result.reason };
  });

  if (out === null) return NextResponse.json({ success: false, error: 'Unknown jobKey' }, { status: 404 });
  if (out.success === false) {
    return NextResponse.json({ success: false, error: out.error }, { status: out.httpStatus ?? 500 });
  }
  return NextResponse.json(out);
}
