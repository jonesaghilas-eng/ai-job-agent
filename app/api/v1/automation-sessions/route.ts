/**
 * Read-only session collection. SEARCH and APPLY are deliberately created only
 * through /api/v1/commands so there is one idempotent command gateway.
 */
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { listAutomationSessions } from '@/lib/autopilot/sessions';
import { withUser } from '@/lib/with-tenant';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const querySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export async function GET(request: Request) {
  const parsed = querySchema.safeParse(Object.fromEntries(new URL(request.url).searchParams));
  if (!parsed.success) {
    return NextResponse.json({ success: false, error: 'Ogiltig sessionsfråga' }, { status: 400 });
  }
  return withUser(async (user) => {
    const sessions = await listAutomationSessions(user.id, parsed.data.limit);
    return NextResponse.json(
      { success: true, sessions },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  });
}

export async function POST() {
  return NextResponse.json(
    { success: false, error: 'Använd /api/v1/commands för att starta Fetch eller Apply' },
    { status: 405, headers: { Allow: 'GET' } },
  );
}
