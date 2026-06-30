import { NextResponse } from 'next/server';
import { resolveWaitpoint, WaitpointNotOpenError } from '@/lib/waitpoint';
import { withUser } from '@/lib/with-tenant';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Resolve a waitpoint (the human's one-tap commit / answer). State-guarded:
 * resolving an already-resolved or expired waitpoint returns 409 rather than
 * re-running the downstream effect.
 */
export async function POST(req: Request) {
  let body: { id?: string; resolution?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }
  if (!body.id) {
    return NextResponse.json({ success: false, error: 'Missing waitpoint id' }, { status: 400 });
  }

  // resolution must be a plain JSON object (reject primitives/arrays); default it.
  const isPlainObject = (v: unknown): v is Record<string, unknown> =>
    typeof v === 'object' && v !== null && !Array.isArray(v);
  if (body.resolution !== undefined && !isPlainObject(body.resolution)) {
    return NextResponse.json({ success: false, error: 'resolution must be an object' }, { status: 400 });
  }

  try {
    return await withUser(async () => {
      const waitpoint = await resolveWaitpoint({
        id: body.id!,
        resolution: (body.resolution ?? { confirmed: true }) as object,
      });
      return NextResponse.json({ success: true, waitpoint });
    });
  } catch (error) {
    if (error instanceof WaitpointNotOpenError) {
      if (error.currentStatus === 'RESOLVED') {
        return NextResponse.json({ success: true, alreadyResolved: true });
      }
      return NextResponse.json(
        { success: false, error: error.message, status: error.currentStatus },
        { status: 409 },
      );
    }
    console.error('Resolve waitpoint failed:', error);
    return NextResponse.json({ success: false, error: 'Failed to resolve waitpoint' }, { status: 500 });
  }
}
