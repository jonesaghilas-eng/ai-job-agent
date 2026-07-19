import { NextResponse } from 'next/server';
import { withUser } from '@/lib/with-tenant';
import { applyTiered } from '@/lib/apply/tiered';
import { logger } from '@/lib/logger';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 120;

/**
 * Apply to ONE job (draft-if-missing → send/queue) and return the precise result
 * + reason. The Applications page calls this per job to show live progress and the
 * exact failure reason for each.
 */
export async function POST(req: Request) {
  let body: { jobId?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }
  if (!body.jobId) {
    return NextResponse.json({ success: false, error: 'Missing jobId' }, { status: 400 });
  }
  try {
    return await withUser(async (user) => {
      const result = await applyTiered(user, body.jobId!);
      return NextResponse.json({ success: true, ...result });
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Apply failed';
    logger.error('apply/one failed:', { error: error instanceof Error ? error.message : String(error) });
    return NextResponse.json({ success: false, error: message }, { status: 500 });
  }
}
