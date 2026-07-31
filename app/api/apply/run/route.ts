import { NextResponse } from 'next/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

export async function POST(req: Request) {
  void req;
  return NextResponse.json({
    success: false,
    error: 'LEGACY_APPLY_RUN_DISABLED',
    replacement: '/api/v1/commands (APPLY + Idempotency-Key)',
  }, { status: 410 });
}
