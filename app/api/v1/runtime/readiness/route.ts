/**
 * GET /api/v1/runtime/readiness
 *
 * Returns runtime health: DB connectivity, worker heartbeat, Keychain access,
 * model provider health.
 */
import { NextResponse } from 'next/server';
import { getRuntimeReadiness } from '@/lib/readiness';
import { getCurrentUserOrNull } from '@/lib/auth';
import { runWithTenant } from '@/lib/tenant';

export async function GET() {
  try {
    const user = await getCurrentUserOrNull();
    if (!user) {
      return NextResponse.json({ error: 'UNAUTHENTICATED' }, { status: 401 });
    }
    const readiness = await runWithTenant(user.id, () => getRuntimeReadiness(user.id));
    return NextResponse.json(readiness, {
      status: readiness.ok ? 200 : 503,
    });
  } catch (error) {
    return NextResponse.json(
      { ok: false, errors: [(error as Error).message] },
      { status: 503 },
    );
  }
}
