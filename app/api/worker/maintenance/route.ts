import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { runAsOperator, setOperator } from '@/lib/tenant';
import { ApplyTaskStatus, refreshApplyRunCounts } from '@/lib/apply/run';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const LEASE_MS = 15 * 60 * 1000;
const MAX_ATTEMPTS = 5;

/**
 * Small, safe maintenance sweep for the Railway worker.
 *
 * Claim also sweeps stale leases, but tying recovery only to claim means a quiet
 * queue can leave stale run counters / orphan rows visible. This route is
 * idempotent and conservative: it only requeues expired worker-owned states and
 * refreshes ApplyRun projections.
 */
export async function POST(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;
  setOperator();

  let body: { limit?: number; dryRun?: boolean } = {};
  try {
    body = await req.json();
  } catch {
    body = {};
  }
  const now = new Date();
  const limit = Math.min(Math.max(Number(body.limit ?? 100), 1), 500);
  const dryRun = body.dryRun === true;
  const staleBefore = new Date(now.getTime() - LEASE_MS);

  const result = await runAsOperator(async () => {
    const staleTasks = await prisma.applyTask.findMany({
      where: {
        status: { in: [ApplyTaskStatus.BROWSER_RUNNING, ApplyTaskStatus.PREPARING] },
        OR: [
          { lease_until: { lt: now } },
          { lease_until: null, updated_at: { lt: staleBefore } },
        ],
      },
      select: { id: true, apply_run_id: true, attempt_count: true },
      take: limit,
    });

    const staleIntentJobs = await prisma.submissionIntent.findMany({
      where: {
        status: { in: ['IN_FLIGHT', 'RECOVERING'] },
        in_flight_at: { lt: new Date(now.getTime() - 30 * 60 * 1000) },
        verified_at: null,
      },
      select: { id: true, job_key: true },
      take: limit,
    });

    if (!dryRun) {
      await Promise.all(
        staleTasks.map((task) =>
          prisma.applyTask.update({
            where: { id: task.id },
            data: task.attempt_count >= MAX_ATTEMPTS
              ? {
                  status: ApplyTaskStatus.FAILED,
                  phase: 'MAINTENANCE_LEASE_EXPIRED',
                  lease_until: null,
                  worker_id: null,
                  next_attempt_at: null,
                  last_error: 'Worker lease expired after max attempts',
                }
              : {
                  status: ApplyTaskStatus.RETRY_SCHEDULED,
                  phase: 'MAINTENANCE_LEASE_EXPIRED_RETRY',
                  lease_until: null,
                  worker_id: null,
                  next_attempt_at: now,
                },
          }),
        ),
      );

      await prisma.submissionIntent.updateMany({
        where: { id: { in: staleIntentJobs.map((intent) => intent.id) } },
        data: {
          status: 'FAILED',
          last_error: 'Maintenance reset stale in-flight submit; worker will verify before any future retry',
        },
      });
    }

    const runIds = [
      ...new Set([
        ...staleTasks.map((task) => task.apply_run_id),
        ...(await prisma.applyRun.findMany({
          where: { status: { in: ['RUNNING', 'PAUSED'] } },
          select: { id: true },
          take: 50,
        })).map((run) => run.id),
      ]),
    ];

    if (!dryRun) {
      await Promise.all(runIds.map((runId) => refreshApplyRunCounts(runId).catch(() => null)));
    }

    return {
      staleTasks: staleTasks.length,
      staleSubmissionIntents: staleIntentJobs.length,
      refreshedRuns: runIds.length,
    };
  });

  return NextResponse.json({ success: true, dryRun, ...result });
}
