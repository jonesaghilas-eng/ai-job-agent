import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { withJobOwner } from '@/lib/worker-scope';
import { claimSubmit } from '@/lib/apply/submission';
import { parsePreferences } from '@/lib/preferences';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Authorize the worker to click submit (writes the IN_FLIGHT marker BEFORE the
 * external action). Default requires the human's resolved CONFIRM_SUBMIT waitpoint.
 * With `auto: true`, authorize WITHOUT a waitpoint — but ONLY if the job owner has
 * explicitly enabled autonomous submit (server-enforced guardrail).
 */
export async function POST(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;

  let body: { jobKey?: string; auto?: boolean };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }
  if (!body.jobKey) {
    return NextResponse.json({ success: false, error: 'Missing jobKey' }, { status: 400 });
  }

  // Scope the IN_FLIGHT marker to the job's owner so it isn't orphaned.
  const result = await withJobOwner(body.jobKey, async (userId) => {
    if (body.auto) {
      // Guardrail: autonomous submit is only allowed if the owner opted in.
      const u = await prisma.user.findUnique({ where: { id: userId }, select: { preferences_json: true } });
      const autoOn = u ? parsePreferences(u.preferences_json).auto_submit : false;
      const runAuthorized = await prisma.applyTask.findFirst({
        where: {
          job_id: body.jobKey!,
          status: 'BROWSER_RUNNING',
          applyRun: { mode: { contains: 'FULL_AUTOPILOT' } },
        },
        select: { id: true },
      });
      const preauthorized = await prisma.waitpoint.count({
        where: { job_key: body.jobKey!, kind: 'CONFIRM_SUBMIT', status: 'RESOLVED' },
      });
      if (!autoOn && !runAuthorized && preauthorized === 0) return { ok: false as const, reason: 'auto_disabled' as const };
      return claimSubmit(body.jobKey!, 'API_AUTO'); // no waitpoint required
    }
    return claimSubmit(body.jobKey!, 'BROWSER_ASSISTED');
  });
  if (result === null) return NextResponse.json({ success: false, error: 'Unknown jobKey' }, { status: 404 });

  return NextResponse.json({ success: true, ...result });
}
