import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { parsePreferences } from '@/lib/preferences';
import { getCurrentUser } from '@/lib/auth';
import { runWithTenant } from '@/lib/tenant';
import { POST as dispatchCommand } from '@/app/api/v1/commands/route';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

// Don't re-source more often than this even if the worker pings eagerly.
const MIN_SOURCING_INTERVAL_MS = 60 * 60 * 1000;
// The queue counts as "hungry" below this many runnable tasks.
const QUEUE_LOW_WATERMARK = 3;

/**
 * Worker-triggered automation: the worker calls this periodically so the
 * pipeline keeps running without manual intervention. When the apply queue is
 * empty/stale and sourcing hasn't run recently, this reuses the FULL run-agent
 * pipeline (sourcing → prefilter → scoring → auto-enqueue with auto_submit)
 * for the local user — same code path as pressing "Kör agenten" in the app.
 *
 * Reconstructed after the data-loss incident: the original 369-line route
 * duplicated the run-agent pipeline; this interpretation delegates to it
 * instead, which is possible because local mode resolves getCurrentUser
 * without cookies.
 */
export async function POST(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;

  if (process.env.NEXUS_LOCAL_MODE !== 'true') {
    return NextResponse.json({ ok: false, reason: 'local_mode_only' });
  }
  if (process.env.AUTO_SOURCE_ENABLED !== 'true') {
    return NextResponse.json({ ok: true, triggered: false, reason: 'automatic_sourcing_disabled' });
  }

  const user = await getCurrentUser();
  // Tenant models require an explicit request context — getCurrentUser alone
  // isn't enough outside runWithTenant.
  return runWithTenant(user.id, async () => {
    const prefs = parsePreferences(user.preferences_json);
    if (prefs.auto_apply === false) {
      return NextResponse.json({ ok: true, triggered: false, reason: 'autopilot_off' });
    }

    // Only source when the queue is actually hungry — the trigger must never
    // become a second, competing scheduler.
    const runnable = await prisma.applyTask.count({
      where: { user_id: user.id, status: { in: ['QUEUED', 'RETRY_SCHEDULED', 'BROWSER_RUNNING'] } },
    });
    if (runnable >= QUEUE_LOW_WATERMARK) {
      return NextResponse.json({ ok: true, triggered: false, reason: 'queue_not_hungry', runnable });
    }

    const lastRun = await prisma.agentRun.findFirst({
      where: { user_id: user.id },
      orderBy: { started_at: 'desc' },
      select: { started_at: true },
    });
    if (lastRun && Date.now() - lastRun.started_at.getTime() < MIN_SOURCING_INTERVAL_MS) {
      return NextResponse.json({ ok: true, triggered: false, reason: 'sourced_recently', lastRunAt: lastRun.started_at });
    }

    // Delegate to the real pipeline. Same request shape the UI sends.
    const inner = new Request(new URL('/api/v1/commands', req.url), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ command: 'SEARCH', payload: { source: 'worker_auto_trigger' } }),
    });
    const res = await dispatchCommand(inner);
    const body = await res.json().catch(() => ({}));
    return NextResponse.json({ ok: res.ok, triggered: true, runAgent: body });
  });
}
