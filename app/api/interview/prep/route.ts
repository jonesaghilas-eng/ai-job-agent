import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getCurrentUser } from '@/lib/auth';
import { generateInterviewPrep } from '@/lib/interview';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/** Generate interview prep (likely questions + grounded answers) for a job. */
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

  const user = await getCurrentUser();
  const job = await prisma.job.findUnique({ where: { id: body.jobId } });
  if (!job) {
    return NextResponse.json({ success: false, error: 'Job not found' }, { status: 404 });
  }

  try {
    const prep = await generateInterviewPrep(user, job);
    return NextResponse.json({ success: true, prep });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to generate interview prep';
    const status = message.includes('API key') ? 400 : 500;
    if (status === 500) console.error('Interview prep failed:', error);
    return NextResponse.json({ success: false, error: message }, { status });
  }
}
