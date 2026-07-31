import { NextResponse } from 'next/server';
import { checkWorkerAuth } from '@/lib/worker-auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Installation-wide worker settings only. Per-profile policy is enforced when
 * tasks are claimed and committed; tenants are never aggregated here.
 */
export async function GET(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;
  return NextResponse.json({ success: true });
}
