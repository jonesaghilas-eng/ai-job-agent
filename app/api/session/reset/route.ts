import { NextResponse } from 'next/server';
import { withUser } from '@/lib/with-tenant';
import { resetWorkspace } from '@/lib/reset';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Manual "start over": clear all sourced jobs/applications/runs (keeps profile). */
export async function POST() {
  return withUser(async () => {
    await resetWorkspace();
    return NextResponse.json({ success: true });
  });
}
