import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getCurrentUser } from '@/lib/auth';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { mapFormFields, type FormField } from '@/lib/forms';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/** Map a page's form fields to grounded answers. Keys + CV stay server-side. */
export async function POST(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;

  let body: { jobKey?: string; fields?: FormField[] };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }
  if (!body.jobKey || !Array.isArray(body.fields)) {
    return NextResponse.json({ success: false, error: 'Require jobKey and fields[]' }, { status: 400 });
  }

  const job = await prisma.job.findUnique({ where: { id: body.jobKey } });
  if (!job) return NextResponse.json({ success: false, error: 'Job not found' }, { status: 404 });

  const user = await getCurrentUser();
  try {
    const result = await mapFormFields(user, job, body.fields);
    return NextResponse.json({ success: true, ...result });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to map fields';
    const status = message.includes('API key') ? 400 : 500;
    if (status === 500) console.error('map-fields failed:', error);
    return NextResponse.json({ success: false, error: message }, { status });
  }
}
