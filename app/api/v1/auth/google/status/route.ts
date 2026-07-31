import { createHash, randomBytes } from 'node:crypto';
import { NextResponse } from 'next/server';
import { setSessionCookie } from '@/lib/auth';
import { prisma } from '@/lib/db';
import { runAsOperator } from '@/lib/tenant';

const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export async function GET(request: Request) {
  // OAuth status polling is part of the sign-in flow — no bootstrap required.
  // The actual session creation is gated by the COMPLETED OAuth transaction.
  const state = new URL(request.url).searchParams.get('state');
  if (!state || state.length > 256) {
    return NextResponse.json({ error: 'INVALID_STATE' }, { status: 400 });
  }

  const rawToken = randomBytes(48).toString('base64url');
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
  const claimed = await runAsOperator(() => prisma.$transaction(async (db) => {
    const transaction = await db.oAuthTransaction.findUnique({ where: { state } });
    if (!transaction) return { status: 'NOT_FOUND' as const };
    if (transaction.status === 'PENDING' && transaction.expires_at > new Date()) {
      return { status: 'PENDING' as const };
    }
    if (transaction.status !== 'COMPLETED' || !transaction.user_id) {
      return { status: transaction.status as string };
    }
    const consumed = await db.oAuthTransaction.updateMany({
      where: { id: transaction.id, status: 'COMPLETED' },
      data: { status: 'CLAIMED' },
    });
    if (consumed.count !== 1) return { status: 'CLAIMED' as const };
    const identity = await db.externalIdentity.findFirst({
      where: { user_id: transaction.user_id, provider: 'google' },
      orderBy: { last_login_at: 'desc' },
    });
    const user = await db.user.findUniqueOrThrow({ where: { id: transaction.user_id } });
    await db.userSession.create({
      data: {
        user_id: user.id,
        session_token: createHash('sha256').update(rawToken).digest('hex'),
        identity_id: identity?.id ?? null,
        expires_at: expiresAt,
      },
    });
    return {
      status: 'AUTHENTICATED' as const,
      user: { id: user.id, name: user.name, email: user.google_email ?? user.email },
    };
  }));

  if (claimed.status === 'PENDING') return NextResponse.json(claimed, { status: 202 });
  if (claimed.status !== 'AUTHENTICATED') {
    return NextResponse.json({ error: `OAUTH_${claimed.status}` }, { status: claimed.status === 'NOT_FOUND' ? 404 : 409 });
  }
  const response = NextResponse.json({ success: true, user: claimed.user });
  setSessionCookie(response, rawToken, expiresAt);
  return response;
}
