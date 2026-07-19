import { NextResponse } from 'next/server';
import { dayBudget } from '@/lib/budget';
import { withUser } from '@/lib/with-tenant';
import { logger } from '@/lib/logger';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Today's AI spend + caps, for the budget panel. */
export async function GET() {
  try {
    return await withUser(async (user) => {
      const budget = await dayBudget(user.id);
      return NextResponse.json({ success: true, budget });
    });
  } catch (error) {
    logger.error('Budget read failed:', { error: error instanceof Error ? error.message : String(error) });
    return NextResponse.json({ success: false, error: 'Failed to read budget' }, { status: 500 });
  }
}
