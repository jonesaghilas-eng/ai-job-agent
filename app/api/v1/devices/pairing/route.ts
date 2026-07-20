import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { withUser } from '@/lib/with-tenant';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET() {
  return withUser(async (user) => {
    const devices = await prisma.devicePairing.findMany({
      where: { user_id: user.id, status: { in: ['PENDING', 'ACTIVE'] } },
      orderBy: { created_at: 'desc' },
      select: { id: true, device_name: true, status: true, expires_at: true, last_seen_at: true, created_at: true },
    });
    return NextResponse.json({ success: true, devices });
  });
}

export async function POST(request: Request) {
  void request;
  return NextResponse.json({
    success: false,
    error: 'REMOTE_PAIRING_NOT_SUPPORTED_IN_SINGLE_USER_V1',
  }, { status: 410 });
}

export async function DELETE(request: Request) {
  const id = new URL(request.url).searchParams.get('id');
  if (!id) return NextResponse.json({ success: false, error: 'Enhets-id saknas' }, { status: 400 });
  return withUser(async (user) => {
    const result = await prisma.devicePairing.updateMany({
      where: { id, user_id: user.id },
      data: { status: 'REVOKED', revoked_at: new Date() },
    });
    return NextResponse.json({ success: true, revoked: result.count });
  });
}
