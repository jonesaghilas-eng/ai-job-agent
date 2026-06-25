import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { checkWorkerAuth } from '@/lib/worker-auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Jobs ready for browser-assisted apply: drafted, on-site form/external target,
 * and not already in progress (no CONFIRM_SUBMIT waitpoint yet). The worker
 * picks these, fills the form, and opens a commit waitpoint.
 */
export async function GET(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;

  const candidates = await prisma.job.findMany({
    where: {
      status: 'DRAFTED',
      apply_method: { in: ['FORM', 'EXTERNAL'] },
      apply_target: { not: null },
    },
    take: 10,
    orderBy: { score: 'desc' },
    select: { id: true, title: true, company: true, apply_target: true, url: true },
  });

  // Exclude jobs already being handled (any CONFIRM_SUBMIT waitpoint exists).
  const inProgress = await prisma.waitpoint.findMany({
    where: { kind: 'CONFIRM_SUBMIT', job_key: { in: candidates.map((c) => c.id) } },
    select: { job_key: true },
  });
  const skip = new Set(inProgress.map((w) => w.job_key));

  const queue = candidates
    .filter((c) => !skip.has(c.id))
    .map((c) => ({ jobKey: c.id, applyUrl: c.apply_target ?? c.url, title: c.title, company: c.company }));

  return NextResponse.json({ success: true, queue });
}
