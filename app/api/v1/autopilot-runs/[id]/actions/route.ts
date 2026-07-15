import { NextResponse } from 'next/server';
import { z } from 'zod';
import { actOnAutopilotRun } from '@/lib/autopilot/service';
import { withUser } from '@/lib/with-tenant';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const schema = z.object({ action: z.enum(['PAUSE', 'RESUME', 'CANCEL']) });

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const parsed = schema.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) return NextResponse.json({ success: false, error: 'Ogiltig åtgärd' }, { status: 400 });
  return withUser(async (user) => {
    const run = await actOnAutopilotRun(id, user.id, parsed.data.action);
    if (!run) return NextResponse.json({ success: false, error: 'Uppdraget hittades inte' }, { status: 404 });
    return NextResponse.json({ success: true, run });
  });
}
