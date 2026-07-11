import { NextResponse } from 'next/server';
import { withUser } from '@/lib/with-tenant';
import { resetWorkspace } from '@/lib/reset';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** End the active search session. Durable jobs/applications/history are kept. */
export async function POST() {
  return withUser(async () => {
    await resetWorkspace();
    return NextResponse.json({ success: true });
  });
}
