import { NextResponse } from 'next/server';
import { setOperator } from '@/lib/tenant';
import { prisma } from '@/lib/db';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { parsePreferences } from '@/lib/preferences';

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
  setOperator(); // trusted worker: operate across users (unscoped)

  const candidates = await prisma.job.findMany({
    where: {
      status: 'DRAFTED',
      apply_method: { in: ['FORM', 'EXTERNAL'] },
      apply_target: { not: null },
    },
    take: 10,
    orderBy: { score: 'desc' },
    select: { id: true, title: true, company: true, apply_target: true, url: true, user_id: true },
  });

  const ids = candidates.map((c) => c.id);
  // Exclude jobs already being handled (any CONFIRM_SUBMIT waitpoint exists)
  // and jobs the worker already failed on (so it doesn't re-loop the same one).
  const [inProgress, failed] = await Promise.all([
    prisma.waitpoint.findMany({
      where: { kind: 'CONFIRM_SUBMIT', job_key: { in: ids } },
      select: { job_key: true },
    }),
    prisma.jobEvent.findMany({
      where: { type: 'ERROR', source: 'worker', job_key: { in: ids } },
      select: { job_key: true },
    }),
  ]);
  const skip = new Set([...inProgress, ...failed].map((w) => w.job_key));
  const ready = candidates.filter((c) => !skip.has(c.id));

  // Resolve each job owner's persistent apply-browser context so the worker drives
  // THAT user's logged-in browser. (User isn't a tenant model — safe under operator.)
  const owners = await prisma.user.findMany({
    where: { id: { in: [...new Set(ready.map((c) => c.user_id))] } },
    select: { id: true, preferences_json: true },
  });
  const prefsByUser = new Map(
    owners.map((u) => {
      const p = parsePreferences(u.preferences_json);
      return [u.id, { contextId: p.browserbase_context_id || null, autoSubmit: p.auto_submit }];
    }),
  );

  const queue = ready.map((c) => ({
    jobKey: c.id,
    applyUrl: c.apply_target ?? c.url,
    title: c.title,
    company: c.company,
    contextId: prefsByUser.get(c.user_id)?.contextId ?? null,
    autoSubmit: prefsByUser.get(c.user_id)?.autoSubmit ?? false,
  }));

  return NextResponse.json({ success: true, queue });
}
