import { NextResponse } from 'next/server';
import { getAutopilotRun } from '@/lib/autopilot/service';
import { withUser } from '@/lib/with-tenant';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return withUser(async (user) => {
    const run = await getAutopilotRun(id, user.id);
    if (!run) return NextResponse.json({ success: false, error: 'Uppdraget hittades inte' }, { status: 404 });
    return NextResponse.json({ success: true, run }, { headers: { 'Cache-Control': 'no-store' } });
  });
}
