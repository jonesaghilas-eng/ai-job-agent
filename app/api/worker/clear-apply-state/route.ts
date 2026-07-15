import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { runAsOperator } from '@/lib/tenant';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 120;

type Body = {
  dryRun?: boolean;
  confirm?: string;
  emails?: string[];
};

const CONFIRM = 'CLEAR_FALSE_APPLIED';

async function audit(userIds?: string[]) {
  const userWhere = userIds?.length ? { id: { in: userIds } } : {};
  const users = await prisma.user.findMany({
    where: userWhere,
    orderBy: { email: 'asc' },
    select: { id: true, email: true },
  });
  const ids = users.map((u) => u.id);
  const where = ids.length ? { user_id: { in: ids } } : {};
  const [
    jobsApplied,
    jobsUnverified,
    appsSubmitted,
    appsUnverified,
    intentsVerified,
    tasksVerified,
    tasksUnverified,
    submittedEvents,
  ] = await Promise.all([
    prisma.job.count({ where: { ...where, status: 'APPLIED' } }),
    prisma.job.count({ where: { ...where, status: 'SUBMIT_UNVERIFIED' } }),
    prisma.application.count({ where: { ...where, status: 'SUBMITTED' } }),
    prisma.application.count({ where: { ...where, status: 'SUBMIT_UNVERIFIED' } }),
    prisma.submissionIntent.count({ where: { ...where, status: 'VERIFIED' } }),
    prisma.applyTask.count({ where: { ...where, status: 'SUBMITTED_VERIFIED' } }),
    prisma.applyTask.count({ where: { ...where, status: 'SUBMIT_UNVERIFIED' } }),
    prisma.jobEvent.count({ where: { ...where, type: 'SUBMITTED' } }),
  ]);
  return {
    users: users.map((u) => ({ id: u.id, email: u.email })),
    totals: {
      jobsApplied,
      jobsUnverified,
      appsSubmitted,
      appsUnverified,
      intentsVerified,
      tasksVerified,
      tasksUnverified,
      submittedEvents,
    },
  };
}

export async function POST(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;

  let body: Body = {};
  try {
    body = await req.json();
  } catch {
    body = {};
  }

  return runAsOperator(async () => {
    const emails = body.emails?.map((email) => email.trim().toLowerCase()).filter(Boolean) ?? [];
    const users = emails.length
      ? await prisma.user.findMany({ where: { email: { in: emails } }, select: { id: true, email: true } })
      : await prisma.user.findMany({ select: { id: true, email: true } });
    const userIds = users.map((u) => u.id);
    const scopeAll = emails.length === 0;
    const before = await audit(scopeAll ? undefined : userIds);

    if (body.dryRun !== false || body.confirm !== CONFIRM) {
      return NextResponse.json({
        success: true,
        dryRun: true,
        requiredConfirm: CONFIRM,
        before,
      });
    }

    const userWhere = scopeAll ? {} : { user_id: { in: userIds } };
    const falseJobIds = (
      await prisma.job.findMany({
        where: { ...userWhere, status: { in: ['APPLIED', 'SUBMIT_UNVERIFIED'] } },
        select: { id: true },
      })
    ).map((job) => job.id);

    const result = await prisma.$transaction(async (tx) => {
      const jobs = falseJobIds.length
        ? await tx.job.updateMany({
            where: { id: { in: falseJobIds } },
            data: {
              status: 'APPROVED',
              last_error: null,
              retry_count: 0,
              next_retry_at: null,
            },
          })
        : { count: 0 };

      const apps = await tx.application.updateMany({
        where: { ...userWhere, status: { in: ['SUBMITTED', 'SUBMIT_UNVERIFIED'] } },
        data: { status: 'APPROVED' },
      });

      const intents = await tx.submissionIntent.updateMany({
        where: { ...userWhere, status: { in: ['VERIFIED', 'IN_FLIGHT', 'RECOVERING', 'FAILED'] } },
        data: {
          status: 'FAILED',
          last_error: 'Cleared false submission state: no real employer/portal confirmation was received.',
          verified_at: null,
          in_flight_at: null,
        },
      });

      const tasks = await tx.applyTask.updateMany({
        where: {
          ...userWhere,
          status: { in: ['SUBMITTED_VERIFIED', 'SUBMIT_UNVERIFIED', 'FAILED', 'BLOCKED_HUMAN'] },
        },
        data: {
          status: 'QUEUED',
          phase: 'CLEARED_FALSE_SUBMISSION_REQUEUED',
          attempt_count: 0,
          attempt_phase: null,
          phase_attempt_count: 0,
          phase_started_at: null,
          phase_deadline_at: null,
          next_attempt_at: new Date(),
          lease_until: null,
          worker_id: null,
          last_error: null,
        },
      });

      const events = await tx.jobEvent.updateMany({
        where: { ...userWhere, type: 'SUBMITTED' },
        data: {
          type: 'ERROR',
          source: 'operator-clear',
          payload: {
            step: 'False submitted event cleared',
            detail: 'Previous SUBMITTED event was corrected because no real employer/portal confirmation was received.',
            corrected_from: 'SUBMITTED',
          },
        },
      });

      const runs = await tx.applyRun.updateMany({
        where: userWhere,
        data: {
          status: 'RUNNING',
          submitted_count: 0,
          unverified_count: 0,
          blocked_count: 0,
          failed_count: 0,
          ended_at: null,
        },
      });

      return {
        jobs: jobs.count,
        applications: apps.count,
        submissionIntents: intents.count,
        applyTasks: tasks.count,
        submittedEvents: events.count,
        applyRuns: runs.count,
      };
    });

    const after = await audit(scopeAll ? undefined : userIds);
    return NextResponse.json({ success: true, dryRun: false, affectedUsers: users, before, result, after });
  });
}
