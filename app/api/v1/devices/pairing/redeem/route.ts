import { NextResponse } from 'next/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  void request;
  return NextResponse.json({
    success: false,
    error: 'REMOTE_PAIRING_NOT_SUPPORTED_IN_SINGLE_USER_V1',
  }, { status: 410 });
}
