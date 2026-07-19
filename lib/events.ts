import type { Prisma } from '@prisma/client';
import { prisma } from './db';
import { logger } from '@/lib/logger';

/**
 * No-discard event store.
 *
 * Every meaningful state change appends an immutable row to `JobEvent`. The
 * domain tables (`Job`, `Application`) are projections — we keep writing them as
 * before, and additionally record the fact here so nothing is ever lost and the
 * timeline is fully auditable / replayable.
 *
 * `job_key` is the stable identity of a posting. Today that is the `Job.id`;
 * content-hash dedup across sources is a later slice. It is deliberately not a
 * foreign key so the history survives row churn.
 */

export const JobEventType = {
  OBSERVED: 'OBSERVED',
  SCORED: 'SCORED',
  RANKED: 'RANKED',
  STRATEGY_SET: 'STRATEGY_SET',
  DRAFTED: 'DRAFTED',
  CRITIQUED: 'CRITIQUED',
  QUEUED: 'QUEUED',
  SUBMITTED: 'SUBMITTED',
  REJECTED: 'REJECTED',
  OUTCOME_RECORDED: 'OUTCOME_RECORDED',
  ERROR: 'ERROR',
  WAITPOINT_CREATED: 'WAITPOINT_CREATED',
  WAITPOINT_RESOLVED: 'WAITPOINT_RESOLVED',
  WAITPOINT_EXPIRED: 'WAITPOINT_EXPIRED',
  // Granular browser-worker progress (which tool/step, fill quality, blockers) so
  // the visualizer shows exactly what the agent is doing in the live browser.
  WORKER_STEP: 'WORKER_STEP',
  // Latest live screenshot frame from the worker's browser (one kept per job) —
  // powers the "watch it work" view. Excluded from the text feed.
  WORKER_FRAME: 'WORKER_FRAME',
  // Telegram bot interactions: questions, answers, skips, tool calls, errors.
  TELEGRAM_AGENT: 'TELEGRAM_AGENT',
} as const;

export type JobEventType = (typeof JobEventType)[keyof typeof JobEventType];

/**
 * Append one event. Best-effort by default: recording history must never break
 * the operation it describes, so failures are logged and swallowed unless the
 * caller opts into `{ strict: true }` (used where the event IS the side effect,
 * e.g. an outcome record).
 */
export async function recordEvent(
  args: {
    jobKey: string;
    type: JobEventType;
    payload?: Prisma.InputJsonValue;
    source?: string;
    runId?: string | null;
    taskId?: string | null;
    sequence?: number | null;
    eventCode?: string | null;
    displayText?: string | null;
    diagnostics?: Prisma.InputJsonValue;
  },
  opts: { strict?: boolean } = {},
): Promise<void> {
  try {
    await prisma.jobEvent.create({
      data: {
        job_key: args.jobKey,
        type: args.type,
        payload: args.payload ?? {},
        source: args.source ?? null,
        run_id: args.runId ?? null,
        task_id: args.taskId ?? null,
        sequence: args.sequence ?? null,
        event_code: args.eventCode ?? args.type,
        display_text: args.displayText ?? null,
        diagnostics: args.diagnostics ?? undefined,
      },
    });
  } catch (error) {
    if (opts.strict) throw error;
    logger.error(`recordEvent(${args.type}) failed for ${args.jobKey}:`, { error: error instanceof Error ? error.message : String(error) });
  }
}

export async function recordEvents(
  events: {
    jobKey: string;
    type: JobEventType;
    payload?: Prisma.InputJsonValue;
    source?: string;
    runId?: string | null;
    taskId?: string | null;
    sequence?: number | null;
    eventCode?: string | null;
    displayText?: string | null;
    diagnostics?: Prisma.InputJsonValue;
  }[],
  opts: { strict?: boolean } = {},
): Promise<void> {
  if (events.length === 0) return;
  try {
    await prisma.jobEvent.createMany({
      data: events.map((e) => ({
        job_key: e.jobKey,
        type: e.type,
        payload: e.payload ?? {},
        source: e.source ?? null,
        run_id: e.runId ?? null,
        task_id: e.taskId ?? null,
        sequence: e.sequence ?? null,
        event_code: e.eventCode ?? e.type,
        display_text: e.displayText ?? null,
        diagnostics: e.diagnostics ?? undefined,
      })),
    });
  } catch (error) {
    if (opts.strict) throw error;
    logger.error(`recordEvents(${events.length}) failed:`, { error: error instanceof Error ? error.message : String(error) });
  }
}

/** Append one ordered event to an AutopilotRun timeline. SQLite serializes the
 * short transaction, giving the UI a stable sequence even across restarts. */
export async function recordRunEvent(args: {
  runId: string;
  jobKey?: string;
  taskId?: string;
  type: JobEventType;
  eventCode: string;
  displayText: string;
  payload?: Prisma.InputJsonValue;
  diagnostics?: Prisma.InputJsonValue;
  source?: string;
}): Promise<void> {
  try {
    await prisma.$transaction(async (tx) => {
      const latest = await tx.jobEvent.aggregate({
        where: { run_id: args.runId },
        _max: { sequence: true },
      });
      await tx.jobEvent.create({
        data: {
          job_key: args.jobKey ?? `run:${args.runId}`,
          type: args.type,
          payload: args.payload ?? {},
          source: args.source ?? 'autopilot',
          run_id: args.runId,
          task_id: args.taskId ?? null,
          sequence: (latest._max.sequence ?? 0) + 1,
          event_code: args.eventCode,
          display_text: args.displayText,
          diagnostics: args.diagnostics ?? undefined,
        },
      });
    });
  } catch (error) {
    logger.error(`recordRunEvent(${args.eventCode}) failed for ${args.runId}:`, { error: error instanceof Error ? error.message : String(error) });
  }
}

/** Full append-only timeline for one job, oldest first. */
export function getJobTimeline(jobKey: string) {
  return prisma.jobEvent.findMany({
    where: { job_key: jobKey },
    orderBy: { occurred_at: 'asc' },
  });
}
