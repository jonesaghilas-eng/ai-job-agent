import { NextResponse } from 'next/server';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { prisma } from '@/lib/db';
import { runAsOperator, runWithTenant } from '@/lib/tenant';
import { upsertHeartbeat, type HeartbeatInput } from '@/lib/ops/heartbeats';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;
  const body = await req.json().catch(() => null) as HeartbeatInput | null;
  if (!body?.service || !body.instanceId || !body.status) {
    return NextResponse.json({ success: false, error: 'INVALID_HEARTBEAT' }, { status: 400 });
  }
  // Worker and Telegram are installation services, not browser sessions. Store
  // one tenant-scoped heartbeat for every available profile so readiness never
  // depends on whichever person happened to use the UI last.
  const users = await runAsOperator(() => prisma.user.findMany({
    where: { is_quarantined: false },
    select: { id: true },
  }));
  await Promise.all(users.map((user) => runWithTenant(user.id, () => upsertHeartbeat(user.id, body))));
  return NextResponse.json({ success: true, profiles: users.length });
}
