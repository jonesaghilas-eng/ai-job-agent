import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { withUser } from '@/lib/with-tenant';
import { scanResume } from '@/lib/resume';
import { logger } from '@/lib/logger';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/** ATS scan: score the CV against a job and list keyword gaps + fixes. */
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
      const job = await prisma.job.findUnique({ where: { id: body.jobId } });
      if (!job) {
        return NextResponse.json({ success: false, error: 'Job not found' }, { status: 404 });
      }
      const scan = await scanResume(user, job);
      return NextResponse.json({ success: true, scan });
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to scan résumé';
    const status = /API key|Confirm profile facts|Raw CV text/i.test(message) ? 400 : 500;
    if (status === 500) logger.error('Résumé scan failed:', { error: error instanceof Error ? error.message : String(error) });
    return NextResponse.json({ success: false, error: message }, { status });
  }
}
