import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { runAsOperator } from '@/lib/tenant';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;

  const audit = await runAsOperator(async () => {
    const [users, apiKeys, jobCounts, totals, applications, runs, applyRuns, applyTasks, waitpoints, recentJobs] = await Promise.all([
      prisma.user.findMany({
        orderBy: { created_at: 'desc' },
        take: 20,
        select: {
          id: true,
          email: true,
          name: true,
          gmail_email: true,
          cv_filename: true,
          cv_text: true,
          default_provider: true,
          default_model: true,
          premium_model: true,
          created_at: true,
        },
      }),
      prisma.apiKey.groupBy({ by: ['user_id', 'provider', 'is_active'], _count: { _all: true } }),
      prisma.job.groupBy({
        by: ['user_id', 'status'],
        _count: { _all: true },
        _avg: { score: true },
      }),
      prisma.job.aggregate({ _count: { _all: true, score: true }, _min: { created_at: true }, _max: { created_at: true } }),
      prisma.application.groupBy({ by: ['user_id', 'status'], _count: { _all: true } }),
      prisma.agentRun.groupBy({
        by: ['user_id', 'status'],
        _count: { _all: true },
        _sum: { jobs_fetched: true, jobs_scored: true, jobs_ranked: true },
      }),
      prisma.applyRun.groupBy({ by: ['user_id', 'status'], _count: { _all: true } }).catch(() => []),
      prisma.applyTask.groupBy({ by: ['user_id', 'status'], _count: { _all: true } }).catch(() => []),
      prisma.waitpoint.groupBy({ by: ['user_id', 'status', 'kind'], _count: { _all: true } }),
      prisma.job.findMany({
        orderBy: { created_at: 'desc' },
        take: 20,
        select: { id: true, user_id: true, title: true, company: true, status: true, score: true, created_at: true },
      }),
    ]);
    return {
      users: users.map((u) => ({
        ...u,
        hasCvText: u.cv_text.trim().length > 0,
        cvTextChars: u.cv_text.length,
        hasCvFile: Boolean(u.cv_filename),
        cv_text: undefined,
      })),
      apiKeys: apiKeys.map((r) => ({ user_id: r.user_id, provider: r.provider, is_active: r.is_active, count: r._count._all })),
      jobCounts: jobCounts.map((r) => ({ user_id: r.user_id, status: r.status, count: r._count._all, avgScore: r._avg.score })),
      totals: {
        jobs: totals._count._all,
        scored: totals._count.score,
        oldest: totals._min.created_at,
        newest: totals._max.created_at,
      },
      applications: applications.map((r) => ({ user_id: r.user_id, status: r.status, count: r._count._all })),
      runs: runs.map((r) => ({
        user_id: r.user_id,
        status: r.status,
        count: r._count._all,
        fetched: r._sum.jobs_fetched ?? 0,
        scored: r._sum.jobs_scored ?? 0,
        ranked: r._sum.jobs_ranked ?? 0,
      })),
      applyRuns: applyRuns.map((r) => ({ user_id: r.user_id, status: r.status, count: r._count._all })),
      applyTasks: applyTasks.map((r) => ({ user_id: r.user_id, status: r.status, count: r._count._all })),
      waitpoints: waitpoints.map((r) => ({ user_id: r.user_id, status: r.status, kind: r.kind, count: r._count._all })),
      recentJobs,
    };
  });

  return NextResponse.json({ success: true, audit });
}
