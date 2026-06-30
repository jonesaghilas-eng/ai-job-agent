import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { runAsOperator } from '@/lib/tenant';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Worker-only polling endpoint used while a live Browserbase handoff is open. */
export async function GET(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;

  const id = new URL(req.url).searchParams.get('id');
  if (!id) return NextResponse.json({ success: false, error: 'Missing waitpoint id' }, { status: 400 });

  const waitpoint = await runAsOperator(() =>
    prisma.waitpoint.findUnique({
      where: { id },
      select: { id: true, status: true, expires_at: true },
    }),
  );
  if (!waitpoint) return NextResponse.json({ success: true, status: 'UNKNOWN' });

  if (waitpoint.status === 'OPEN' && waitpoint.expires_at && waitpoint.expires_at.getTime() < Date.now()) {
    await runAsOperator(() =>
      prisma.waitpoint.updateMany({
        where: { id, status: 'OPEN' },
        data: { status: 'EXPIRED' },
      }),
    );
    return NextResponse.json({ success: true, status: 'EXPIRED' });
  }

  return NextResponse.json({ success: true, status: waitpoint.status });
}
