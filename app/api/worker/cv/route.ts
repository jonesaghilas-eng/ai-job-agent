import { NextResponse } from 'next/server';
import { runAsOperator } from '@/lib/tenant';
import { prisma } from '@/lib/db';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { verifiedCandidateSnapshotHash } from '@/lib/apply/snapshot-hashes';
import { resolveCurrentCvUpload } from '@/lib/apply/cv-artifact';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Serve the exact current host-controlled CV bytes to the browser worker.
 * A valid job-specific grounded artifact is preferred; otherwise the immutable
 * original is returned. External engines never receive a reusable URL.
 */
export async function GET(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;

  const jobKey = new URL(req.url).searchParams.get('jobKey');
  if (!jobKey) return NextResponse.json({ success: false, error: 'Missing jobKey' }, { status: 400 });

  const resolved = await runAsOperator(async () => prisma.$transaction(async (tx) => {
    const job = await tx.job.findUnique({
      where: { id: jobKey },
      select: { id: true, user_id: true, title: true, company: true, description: true },
    });
    if (!job) return { state: 'JOB_NOT_FOUND' as const, upload: null };
    const user = await tx.user.findUnique({
      where: { id: job.user_id },
      select: { cv_file: true, cv_filename: true, cv_mime: true, cv_text: true, name: true, email: true },
    });
    if (!user) return { state: 'CV_NOT_FOUND' as const, upload: null };
    const factHash = await verifiedCandidateSnapshotHash(tx, job.user_id);
    const upload = await resolveCurrentCvUpload(
      tx,
      { ...user, id: job.user_id },
      job,
      factHash,
    );
    return {
      state: upload ? 'OK' as const : 'CV_NOT_FOUND' as const,
      upload,
    };
  }));
  if (resolved.state === 'JOB_NOT_FOUND') {
    return NextResponse.json({ success: false, error: 'Job not found' }, { status: 404 });
  }
  if (!resolved.upload) {
    return NextResponse.json({ success: false, error: 'No current CV available' }, { status: 404 });
  }
  return new Response(new Uint8Array(resolved.upload.bytes), {
    status: 200,
    headers: {
      'Content-Type': resolved.upload.mime,
      'X-Filename': resolved.upload.filename,
      'X-Nexus-Document-Hash': resolved.upload.documentHash,
      'X-Nexus-CV-Source': resolved.upload.source,
      'Cache-Control': 'no-store',
    },
  });
}
