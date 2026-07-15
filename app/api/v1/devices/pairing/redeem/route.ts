import { createHash, randomBytes } from 'node:crypto';
import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import {
  DEVICE_COOKIE,
  DEVICE_SESSION_DAYS,
  hashDeviceSessionId,
  signDeviceSession,
} from '@/lib/device-session';
import { checkBrowserMutationSecurity, isLoopbackHostname } from '@/lib/request-security';
import { runAsOperator } from '@/lib/tenant';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export async function POST(request: Request) {
  const csrf = checkBrowserMutationSecurity(request);
  if (!csrf.ok) return NextResponse.json({ success: false, error: csrf.reason }, { status: 403 });

  const requestUrl = new URL(request.url);
  if (requestUrl.protocol !== 'https:' && !isLoopbackHostname(requestUrl.hostname)) {
    return NextResponse.json({ success: false, error: 'HTTPS_REQUIRED' }, { status: 426 });
  }

  const parsed = await request.json().catch(() => null) as unknown;
  const body = parsed && typeof parsed === 'object' ? parsed as { token?: unknown; deviceName?: unknown } : {};
  const token = typeof body.token === 'string' ? body.token.trim() : '';
  if (!/^[A-Za-z0-9_-]{40,128}$/.test(token)) {
    return NextResponse.json({ success: false, error: 'Parkopplingslänken är ogiltig' }, { status: 400 });
  }

  const pairingTokenHash = hashToken(token);
  const sid = randomBytes(32).toString('base64url');
  const expiresAt = Date.now() + DEVICE_SESSION_DAYS * 24 * 60 * 60_000;
  const deviceName = typeof body.deviceName === 'string'
    ? body.deviceName.trim().slice(0, 80) || 'Mobil enhet'
    : 'Mobil enhet';

  const pairing = await runAsOperator(() => prisma.$transaction(async (tx) => {
    const candidate = await tx.devicePairing.findUnique({
      where: { token_hash: pairingTokenHash },
      select: { id: true, user_id: true, status: true, expires_at: true },
    });
    if (!candidate || candidate.status !== 'PENDING' || candidate.expires_at.getTime() <= Date.now()) return null;

    // Conditional update is the single-use boundary. Concurrent redeemers can
    // both observe PENDING, but exactly one can change the original token hash.
    const consumed = await tx.devicePairing.updateMany({
      where: {
        id: candidate.id,
        user_id: candidate.user_id,
        token_hash: pairingTokenHash,
        status: 'PENDING',
        expires_at: { gt: new Date() },
      },
      data: {
        token_hash: hashDeviceSessionId(sid),
        status: 'ACTIVE',
        device_name: deviceName,
        expires_at: new Date(expiresAt),
        last_seen_at: new Date(),
      },
    });
    return consumed.count === 1 ? { id: candidate.id, userId: candidate.user_id } : null;
  }));

  if (!pairing) {
    return NextResponse.json({ success: false, error: 'Parkopplingslänken har gått ut eller redan använts' }, { status: 410 });
  }

  const response = NextResponse.json({ success: true, redirectTo: '/autopilot' });
  response.cookies.set(DEVICE_COOKIE, signDeviceSession({
    v: 2,
    sub: pairing.userId,
    pairingId: pairing.id,
    sid,
    exp: expiresAt,
  }), {
    httpOnly: true,
    secure: new URL(request.url).protocol === 'https:',
    sameSite: 'strict',
    path: '/',
    expires: new Date(expiresAt),
    priority: 'high',
  });
  return response;
}
