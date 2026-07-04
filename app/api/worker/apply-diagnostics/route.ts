import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { runAsOperator, setOperator } from '@/lib/tenant';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;
  setOperator();

  const email = new URL(req.url).searchParams.get('email');

  return runAsOperator(async () => {
    const user = email
      ? await prisma.user.findFirst({
          where: { OR: [{ email }, { gmail_email: email }] },
          select: { id: true, email: true, gmail_email: true, name: true },
        })
      : null;
    if (email && !user) {
      return NextResponse.json({
        success: true,
        user: null,
        counts: { currentQueueCandidates: 0, urlFallbackCandidates: 0 },
        jobStatus: [],
        taskStatus: [],
        openWaitpoints: [],
        tasks: [],
        approvedJobs: [],
      });
    }
    const userWhere = user ? { user_id: user.id } : {};

    const [
      jobStatus,
      taskStatus,
      openWaitpoints,
      queuedTasks,
      approvedJobs,
      currentQueueCandidates,
      urlFallbackCandidates,
    ] = await Promise.all([
      prisma.job.groupBy({
        by: ['status', 'apply_method'],
        where: userWhere,
        _count: { _all: true },
      }),
      prisma.applyTask.groupBy({
        by: ['status', 'phase'],
        where: userWhere,
        _count: { _all: true },
      }),
      prisma.waitpoint.findMany({
        where: { ...userWhere, status: 'OPEN' },
        orderBy: { created_at: 'desc' },
        take: 20,
        select: {
          id: true,
          user_id: true,
          job_key: true,
          kind: true,
          prompt: true,
          created_at: true,
        },
      }),
      prisma.applyTask.findMany({
        where: {
          ...userWhere,
          status: {
            in: [
              'QUEUED',
              'RETRY_SCHEDULED',
              'BROWSER_RUNNING',
              'BLOCKED_HUMAN',
              'FAILED',
              'SUBMIT_UNVERIFIED',
            ],
          },
        },
        orderBy: { updated_at: 'desc' },
        take: 80,
        select: {
          id: true,
          user_id: true,
          job_id: true,
          status: true,
          phase: true,
          provider: true,
          attempt_count: true,
          next_attempt_at: true,
          lease_until: true,
          worker_id: true,
          last_error: true,
          updated_at: true,
        },
      }),
      prisma.job.findMany({
        where: { ...userWhere, status: 'APPROVED' },
        orderBy: [{ score: 'desc' }],
        take: 60,
        select: {
          id: true,
          user_id: true,
          title: true,
          company: true,
          status: true,
          apply_method: true,
          apply_target: true,
          url: true,
          score: true,
          last_error: true,
        },
      }),
      prisma.job.count({
        where: {
          ...userWhere,
          status: 'APPROVED',
          apply_method: { in: ['FORM', 'EXTERNAL'] },
          apply_target: { not: null },
        },
      }),
      prisma.job.count({
        where: {
          ...userWhere,
          status: 'APPROVED',
          apply_method: { in: ['FORM', 'EXTERNAL'] },
          OR: [{ apply_target: { not: null } }, { url: { not: '' } }],
        },
      }),
    ]);

    const jobIds = [
      ...new Set([
        ...queuedTasks.map((task) => task.job_id),
        ...openWaitpoints.map((wp) => wp.job_key),
      ]),
    ];
    const relatedJobs = await prisma.job.findMany({
      where: { id: { in: jobIds } },
      select: {
        id: true,
        user_id: true,
        title: true,
        company: true,
        status: true,
        apply_method: true,
        apply_target: true,
        url: true,
        score: true,
        last_error: true,
      },
    });
    const jobById = new Map(relatedJobs.map((job) => [job.id, job]));

    return NextResponse.json({
      success: true,
      user,
      counts: {
        currentQueueCandidates,
        urlFallbackCandidates,
      },
      jobStatus,
      taskStatus,
      openWaitpoints: openWaitpoints.map((wp) => ({
        ...wp,
        job: jobById.get(wp.job_key) ?? null,
      })),
      tasks: queuedTasks.map((task) => ({
        ...task,
        job: jobById.get(task.job_id) ?? null,
      })),
      approvedJobs,
    });
  });
}
