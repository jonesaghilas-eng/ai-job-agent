import { NextResponse } from 'next/server';
import { runAsOperator } from '@/lib/tenant';
import { prisma } from '@/lib/db';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { buildGeneratedCvPdf } from '@/lib/generated-cv-pdf';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Serve the job owner's stored CV file to the browser worker so it can upload it
 * on application forms. Worker-only (WORKER_SECRET). Keys/profile stay server-side;
 * only the CV bytes the candidate already uploaded are returned.
 */
export async function GET(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;

  const jobKey = new URL(req.url).searchParams.get('jobKey');
  if (!jobKey) return NextResponse.json({ success: false, error: 'Missing jobKey' }, { status: 400 });

  const job = await runAsOperator(async () => await prisma.job.findUnique({ where: { id: jobKey } }));
  if (!job) return NextResponse.json({ success: false, error: 'Job not found' }, { status: 404 });
  const user = await runAsOperator(
    async () =>
      await prisma.user.findUnique({
        where: { id: job.user_id },
        select: { cv_file: true, cv_filename: true, cv_mime: true, cv_text: true, name: true, email: true },
      }),
  );
  if (!user?.cv_file) {
    if (!user?.cv_text?.trim()) {
      return NextResponse.json({ success: false, error: 'No CV file on file' }, { status: 404 });
    }
    const generated = buildGeneratedCvPdf({ name: user.name, email: user.email, cvText: user.cv_text });
    return new Response(new Uint8Array(generated), {
      status: 200,
      headers: {
        'Content-Type': 'application/pdf',
        'X-Filename': 'Generated-CV.pdf',
        'X-Generated-CV': 'true',
        'Cache-Control': 'no-store',
      },
    });
  }

  // cv_file is stored as base64 text (see schema + cv-upload) — decode to bytes.
  const buf = Buffer.from(user.cv_file, 'base64');
  if (buf.length === 0) {
    return NextResponse.json({ success: false, error: 'CV file is empty — re-upload it' }, { status: 404 });
  }
  return new Response(new Uint8Array(buf), {
    status: 200,
    headers: {
      'Content-Type': user.cv_mime || 'application/octet-stream',
      'X-Filename': user.cv_filename || 'CV.pdf',
      'Cache-Control': 'no-store',
    },
  });
}
