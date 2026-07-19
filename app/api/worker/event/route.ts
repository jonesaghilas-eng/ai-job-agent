import { NextResponse } from 'next/server';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { withJobOwner } from '@/lib/worker-scope';
import { recordEvent, recordRunEvent, JobEventType } from '@/lib/events';
import { prisma } from '@/lib/db';
import { APPLY_PHASE_TIMEOUT_MS } from '@/lib/apply/retry-policy';
import { logger } from '@/lib/logger';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Granular browser-worker progress for the live visualizer: the worker posts a
 * step ("Öppnade webbläsaren", "Fyllde 6 av 8 fält", "Laddade upp CV", …) at each
 * stage so the user sees exactly what the agent is doing in the real browser.
 * Best-effort — telemetry must never block the worker, so failures just 200.
 */
export async function POST(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;

  type EventPayload = {
    jobKey: string;
    step: string;
    detail?: string;
    level?: string;
    data?: unknown;
    runId?: string | null;
    taskId?: string | null;
  };
  let body: {
    jobKey?: string;
    step?: string;
    detail?: string;
    level?: string;
    data?: unknown;
    runId?: string | null;
    taskId?: string | null;
    events?: EventPayload[];
  };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }

  const events: EventPayload[] | null =
    body.events && Array.isArray(body.events) && body.events.length > 0
      ? body.events.filter((e): e is EventPayload => Boolean(e.jobKey && e.step))
      : body.jobKey && body.step
        ? [body as EventPayload]
        : null;
  if (!events) {
    return NextResponse.json({ success: false, error: 'Missing jobKey or step' }, { status: 400 });
  }

  for (const ev of events) {
    const data = ev.data && typeof ev.data === 'object' && JSON.stringify(ev.data).length <= 20_000 ? ev.data : undefined;
    try {
      await withJobOwner(ev.jobKey, async () => {
        const type = ev.level === 'error' ? JobEventType.ERROR : JobEventType.WORKER_STEP;
        const payload = { step: ev.step, detail: ev.detail ?? null, ...(data ? { data } : {}) };
        let runId: string | null = null;
        let taskId: string | null = null;
        if (ev.taskId) {
          const task = await prisma.applyTask.findFirst({
            where: { id: ev.taskId, job_id: ev.jobKey },
            select: { id: true, applyRun: { select: { autopilot_run_id: true } } },
          });
          if (task && (!ev.runId || task.applyRun.autopilot_run_id === ev.runId)) {
            taskId = task.id;
            runId = task.applyRun.autopilot_run_id;
            await prisma.applyTask.updateMany({
              where: { id: task.id, status: { in: ['PREPARING', 'BROWSER_RUNNING'] } },
              data: {
                last_progress_at: new Date(),
                phase_deadline_at: new Date(Date.now() + APPLY_PHASE_TIMEOUT_MS),
              },
            });
          }
        }

        if (runId) {
          const eventCode = `WORKER_${ev.step
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
            .toUpperCase()
            .replace(/[^A-Z0-9]+/g, '_')
            .replace(/^_+|_+$/g, '')
            .slice(0, 80) || 'STEP'}`;
          await recordRunEvent({
            runId,
            jobKey: ev.jobKey,
            taskId: taskId ?? undefined,
            type,
            eventCode,
            displayText: ev.step,
            payload,
            diagnostics: ev.level === 'error' ? { detail: ev.detail ?? null, data: data ?? null } : undefined,
            source: 'worker',
          });
          return;
        }

        await recordEvent({
          jobKey: ev.jobKey,
          type,
          payload,
          source: 'worker',
          taskId: ev.taskId ?? null,
          runId: ev.runId ?? null,
          displayText: ev.step,
        });
      });
    } catch (e) {
      logger.error('worker/event failed:', { error: e instanceof Error ? e.message : String(e) });
    }
  }
  return NextResponse.json({ success: true });
}
