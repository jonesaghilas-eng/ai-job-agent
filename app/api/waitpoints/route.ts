import { NextResponse } from 'next/server';
import { listOpenWaitpoints } from '@/lib/waitpoint';
import { getCurrentUser } from '@/lib/auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Open waitpoints awaiting a human — the review queue's pause list. */
export async function GET() {
  try {
    await getCurrentUser(); // sets tenant context; waitpoints auto-scoped per user
    const waitpoints = await listOpenWaitpoints();
    return NextResponse.json({ success: true, waitpoints });
  } catch (error) {
    console.error('List waitpoints failed:', error);
    return NextResponse.json({ success: false, error: 'Failed to load waitpoints' }, { status: 500 });
  }
}
