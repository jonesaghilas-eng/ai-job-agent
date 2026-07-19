import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { withUser } from '@/lib/with-tenant';
import { buildResume } from '@/lib/resume';
import { persistGroundedResumeArtifact } from '@/lib/apply/cv-artifact';
import { logger } from '@/lib/logger';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/** Build a tailored, ATS-friendly résumé from the profile graph (optionally for a job). */
export async function POST(req: Request) {
  let body: { jobId?: string };
  try {
    body = await req.json();
  } catch {
    body = {};
  }

  try {
    return await withUser(async (user) => {
      const job = body.jobId ? await prisma.job.findUnique({ where: { id: body.jobId } }) : null;
      if (body.jobId && !job) {
        return NextResponse.json({ success: false, error: 'Job not found' }, { status: 404 });
      }
      const resume = await buildResume(user, job);
      const artifactId = await persistGroundedResumeArtifact(
        prisma,
        user.id,
        job,
        resume,
      );
      return NextResponse.json({ success: true, resume, artifactId });
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to build résumé';
    const status = /API key|verified|Confirm profile facts|No verified/i.test(message) ? 400 : 500;
    if (status === 500) logger.error('Résumé build failed:', { error: error instanceof Error ? error.message : String(error) });
    return NextResponse.json({ success: false, error: message }, { status });
  }
}
