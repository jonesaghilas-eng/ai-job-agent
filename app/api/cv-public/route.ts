import crypto from 'crypto';
import { NextResponse } from 'next/server';
import { runAsOperator, setOperator } from '@/lib/tenant';
import { prisma } from '@/lib/db';
import { buildGeneratedCvPdf } from '@/lib/generated-cv-pdf';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Signed, short-lived public CV link — for browser agents that must DOWNLOAD the
 * CV themselves (self-hosted Skyvern's upload action fetches from a URL; its
 * /upload_file storage is cloud-only, so the worker can't pre-upload the file).
 *
 * Auth: HMAC-SHA256 over `${jobKey}.${exp}` keyed with WORKER_SECRET, generated
 * by the worker (which holds the same secret). No session, no key exposure —
 * the URL only ever serves the CV bytes the candidate already uploaded, and
 * expires (exp is epoch-seconds, max ~2h ahead).
 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const jobKey = url.searchParams.get('jobKey') ?? '';
  const exp = Number(url.searchParams.get('exp') ?? 0);
  const sig = url.searchParams.get('sig') ?? '';
  const secret = process.env.WORKER_SECRET ?? '';
  if (!secret || !jobKey || !exp || !sig) {
    return NextResponse.json({ success: false, error: 'Bad link' }, { status: 400 });
  }
  const now = Math.floor(Date.now() / 1000);
  if (exp < now || exp > now + 2 * 60 * 60 + 300) {
    return NextResponse.json({ success: false, error: 'Link expired' }, { status: 403 });
  }
  const expected = crypto.createHmac('sha256', secret).update(`${jobKey}.${exp}`).digest('hex');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return NextResponse.json({ success: false, error: 'Invalid signature' }, { status: 403 });
  }

  setOperator();
  const job = await runAsOperator(async () => await prisma.job.findUnique({ where: { id: jobKey }, select: { user_id: true } }));
  if (!job) return NextResponse.json({ success: false, error: 'Not found' }, { status: 404 });
  const user = await runAsOperator(
    async () =>
      await prisma.user.findUnique({
        where: { id: job.user_id },
        select: { cv_file: true, cv_filename: true, cv_mime: true, cv_text: true, name: true, email: true },
      }),
  );
  if (!user?.cv_file) {
    if (!user?.cv_text?.trim()) return NextResponse.json({ success: false, error: 'No CV' }, { status: 404 });
    const generated = buildGeneratedCvPdf({ name: user.name, email: user.email, cvText: user.cv_text });
    return new Response(new Uint8Array(generated), {
      status: 200,
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': 'attachment; filename="Generated-CV.pdf"',
        'Cache-Control': 'no-store',
      },
    });
  }
  const buf = Buffer.from(user.cv_file, 'base64');
  if (buf.length === 0) return NextResponse.json({ success: false, error: 'Empty CV' }, { status: 404 });
  const filename = (user.cv_filename || 'CV.pdf').replace(/[^\w. -]/g, '_');
  return new Response(new Uint8Array(buf), {
    status: 200,
    headers: {
      'Content-Type': user.cv_mime || 'application/pdf',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Cache-Control': 'no-store',
    },
  });
}
