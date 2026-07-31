import { NextResponse } from 'next/server';
import { z } from 'zod';
import { actOnAutomationSession, getAutomationSession } from '@/lib/autopilot/sessions';
import { withUser } from '@/lib/with-tenant';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const patchSchema = z.object({ action: z.enum(['PAUSE', 'RESUME', 'CANCEL']) });

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  return withUser(async (user) => {
    const session = await getAutomationSession(id, user.id);
    return session
      ? NextResponse.json({ success: true, session }, { headers: { 'Cache-Control': 'no-store' } })
      : NextResponse.json({ success: false, error: 'SESSION_NOT_FOUND' }, { status: 404 });
  });
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const parsed = patchSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ success: false, error: 'Ogiltig sessionsåtgärd' }, { status: 400 });
  }
  const { id } = await params;
  return withUser(async (user) => {
    const before = await getAutomationSession(id, user.id);
    if (!before) return NextResponse.json({ success: false, error: 'SESSION_NOT_FOUND' }, { status: 404 });

    const allowed = parsed.data.action === 'PAUSE'
      ? ['CREATED', 'RUNNING', 'INTERRUPTED'].includes(before.status)
      : parsed.data.action === 'RESUME'
        ? before.status === 'PAUSED'
        : !['COMPLETED', 'COMPLETED_WITH_BLOCKERS', 'CANCELLED', 'FAILED'].includes(before.status);
    if (!allowed) {
      return NextResponse.json(
        { success: false, error: 'INVALID_SESSION_TRANSITION', currentStatus: before.status },
        { status: 409 },
      );
    }

    const session = await actOnAutomationSession(id, user.id, parsed.data.action);
    return NextResponse.json({ success: true, session });
  });
}

/** Durable audit history is intentionally immutable. */
export async function DELETE() {
  return NextResponse.json(
    { success: false, error: 'Sessionshistorik kan inte raderas' },
    { status: 405, headers: { Allow: 'GET, PATCH' } },
  );
}
