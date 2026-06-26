import { NextResponse } from 'next/server';
import { getCurrentUser } from '@/lib/auth';
import { resetWorkspace } from '@/lib/reset';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Manual "start over": clear all sourced jobs/applications/runs (keeps profile). */
export async function POST() {
  await getCurrentUser();
  await resetWorkspace();
  return NextResponse.json({ success: true });
}
