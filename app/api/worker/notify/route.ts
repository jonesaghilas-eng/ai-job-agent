import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { withJobOwner } from '@/lib/worker-scope';
import { notifyWorkerEvent } from '@/lib/notify';
import { recordEvent, JobEventType } from '@/lib/events';
import { z } from 'zod';
import { logger } from '@/lib/logger';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Worker-initiated Telegram notifications: job completed, blocked, failed, etc.
 * Keeps the worker (which has no Telegram/DB access of its own) decoupled from
 * messaging while ensuring the user always knows what the agent did or needs.
 */
const payloadSchema = z.object({
  jobKey: z.string().trim().min(1).max(200),
  kind: z.enum(['completed', 'blocked', 'failed', 'unverified', 'skipped', 'info']).default('info'),
  title: z.string().max(300).default(''),
  company: z.string().max(300).default(''),
  detail: z.string().max(4000).default(''),
});

export async function POST(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;

  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }
  const parsed = payloadSchema.safeParse(raw);
  if (!parsed.success) {
    return NextResponse.json({ success: false, error: 'Invalid notification payload' }, { status: 400 });
  }
  const { jobKey, kind, title, company, detail } = parsed.data;

  try {
    await withJobOwner(jobKey, async (userId) => {
      const job = await prisma.job.findFirst({
        where: { id: jobKey, user_id: userId },
        select: { title: true, company: true },
      });
      if (!job) return;
      const task = await prisma.applyTask.findFirst({
        where: { user_id: userId, job_id: jobKey },
        orderBy: { updated_at: 'desc' },
        select: { id: true, apply_run_id: true },
      });
      await notifyWorkerEvent({
        userId,
        kind,
        jobId: jobKey,
        runId: task?.apply_run_id ?? null,
        taskId: task?.id ?? null,
        title: title || job.title,
        company: company || job.company,
        detail,
      });

      await recordEvent({
        jobKey,
        type: JobEventType.TELEGRAM_AGENT,
        payload: { source: 'worker_notify', kind, title, company, detail: detail?.slice(0, 200) },
        source: 'worker',
      }).catch(() => {});
    });
  } catch (e) {
    logger.error('worker/notify failed:', { error: e instanceof Error ? e.message : String(e) });
    return NextResponse.json(
      { success: false, error: e instanceof Error ? e.message : 'Notification delivery failed' },
      { status: 502 },
    );
  }
  return NextResponse.json({ success: true });
}
