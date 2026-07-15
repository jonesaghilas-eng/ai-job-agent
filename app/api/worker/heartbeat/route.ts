import { NextResponse } from 'next/server';
import { getCurrentUser } from '@/lib/auth';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { runWithTenant } from '@/lib/tenant';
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
  const user = await getCurrentUser();
  await runWithTenant(user.id, () => upsertHeartbeat(user.id, body));
  return NextResponse.json({ success: true });
}
