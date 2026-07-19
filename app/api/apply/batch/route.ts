import { NextResponse } from 'next/server';
import { withUser } from '@/lib/with-tenant';
import { applyBatch } from '@/lib/apply/tiered';
import { logger } from '@/lib/logger';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300; // drafting missing letters inline takes longer

/**
 * Apply to all drafted jobs (or a given subset) with the tiered router: emails go
 * out now via the user's Gmail; form/external are reported as needing the browser
 * agent. Returns a per-status summary.
 */
export async function POST(req: Request) {
  let body: { jobIds?: string[] } = {};
  try {
    body = await req.json();
  } catch {
    body = {};
  }
  try {
    return await withUser(async (user) => {
      const summary = await applyBatch(user, body.jobIds);
      return NextResponse.json({ success: true, summary });
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Batch apply failed';
    logger.error('apply/batch failed:', { error: error instanceof Error ? error.message : String(error) });
    return NextResponse.json({ success: false, error: message }, { status: 500 });
  }
}
