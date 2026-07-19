import { NextResponse } from 'next/server';
import { withUser } from '@/lib/with-tenant';
import { draftForJob } from '@/lib/apply/draft';
import { logger } from '@/lib/logger';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/** Generate (or regenerate) a tailored cover-letter draft for a single job. */
export async function POST(req: Request) {
  let body: { jobId?: string; letterModel?: string };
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
      const { letter } = await draftForJob(user, body.jobId!, body.letterModel);
      return NextResponse.json({ success: true, letter });
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to draft';
    const status = /API key|CV/.test(message) ? 400 : message === 'Job not found' ? 404 : 500;
    if (status === 500) logger.error('Draft failed:', { error: error instanceof Error ? error.message : String(error) });
    return NextResponse.json({ success: false, error: message }, { status });
  }
}
