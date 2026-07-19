import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { withJobOwner } from '@/lib/worker-scope';
import { parsePreferences, sanitizePreferences } from '@/lib/preferences';
import { logger } from '@/lib/logger';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const ENGINES = new Set(['stagehand', 'skyvern', 'playwright']);

/**
 * Self-improvement feedback: the worker reports which engine produced which
 * outcome on which provider. The claim/queue routes plumb the accumulated stats
 * back to the worker, which orders its engines by what historically works there.
 */
export async function POST(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;

  let body: { jobKey?: string; provider?: string; engine?: string; ok?: boolean };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }
  const provider = (body.provider ?? '').trim().slice(0, 40);
  const engine = (body.engine ?? '').trim().toLowerCase();
  if (!body.jobKey || !provider || !ENGINES.has(engine) || typeof body.ok !== 'boolean') {
    return NextResponse.json({ success: false, error: 'Missing jobKey/provider/engine/ok' }, { status: 400 });
  }

  try {
    await withJobOwner(body.jobKey, async (userId) => {
      const user = await prisma.user.findUnique({ where: { id: userId }, select: { preferences_json: true } });
      if (!user) return;
      const prefs = parsePreferences(user.preferences_json);
      const stats = { ...prefs.apply_engine_stats };
      const forProvider = { ...(stats[provider] ?? {}) };
      const s = forProvider[engine] ?? { ok: 0, fail: 0, lastAt: new Date(0).toISOString() };
      forProvider[engine] = {
        ok: s.ok + (body.ok ? 1 : 0),
        fail: s.fail + (body.ok ? 0 : 1),
        lastAt: new Date().toISOString(),
      };
      stats[provider] = forProvider;
      const next = sanitizePreferences({ apply_engine_stats: stats }, prefs);
      await prisma.user.update({ where: { id: userId }, data: { preferences_json: JSON.stringify(next) } });
    });
  } catch (e) {
    logger.error('worker/engine-outcome failed:', { error: e instanceof Error ? e.message : String(e) });
  }
  return NextResponse.json({ success: true });
}
