import { NextResponse } from 'next/server';
import { z } from 'zod';
import { createUserSession, hasDesktopBootstrapRequest, setSessionCookie } from '@/lib/auth';
import { prisma } from '@/lib/db';
import { hasValidDesktopBootstrap } from '@/lib/request-security';
import { runAsOperator } from '@/lib/tenant';

const selectSchema = z.object({ userId: z.string().uuid() });

export async function GET(request: Request) {
  // Profile names, e-mail addresses and pictures are tenant metadata. The
  // native shell may show them before a user session exists, but an arbitrary
  // localhost web page must not be able to enumerate them.
  if (!hasValidDesktopBootstrap(request.headers)) {
    return NextResponse.json({ error: 'NATIVE_BOOTSTRAP_REQUIRED' }, { status: 401 });
  }
  const profiles = await runAsOperator(() => prisma.user.findMany({
    orderBy: [{ updated_at: 'desc' }, { created_at: 'asc' }],
    select: {
      id: true,
      name: true,
      email: true,
      google_email: true,
      google_picture: true,
      google_sub: true,
      is_quarantined: true,
      updated_at: true,
    },
  }));
  return NextResponse.json({
    profiles: profiles.map((profile) => ({
      id: profile.id,
      name: profile.name || 'Namnlös profil',
      email: profile.google_email ?? profile.email,
      picture: profile.google_picture,
      googleVerified: Boolean(profile.google_sub),
      available: !profile.is_quarantined,
      updatedAt: profile.updated_at,
    })),
  });
}

export async function POST(request: Request) {
  if (!(await hasDesktopBootstrapRequest())) {
    return NextResponse.json({ error: 'NATIVE_BOOTSTRAP_REQUIRED' }, { status: 401 });
  }
  const parsed = selectSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: 'INVALID_PROFILE_SELECTION' }, { status: 400 });
  }
  const body = parsed.data;
  const profile = await runAsOperator(() => prisma.user.findUnique({ where: { id: body.userId } }));
  if (!profile || profile.is_quarantined) {
    return NextResponse.json({ error: 'PROFILE_UNAVAILABLE' }, { status: 404 });
  }
  if (profile.google_sub) {
    return NextResponse.json({ error: 'GOOGLE_REAUTH_REQUIRED' }, { status: 403 });
  }
  const identity = await runAsOperator(() => prisma.externalIdentity.findFirst({
    where: { user_id: profile.id, provider: 'google' },
    orderBy: { last_login_at: 'desc' },
  }));
  const session = await createUserSession(profile.id, identity?.id);
  const response = NextResponse.json({
    success: true,
    profile: { id: profile.id, name: profile.name, email: profile.google_email ?? profile.email },
  });
  setSessionCookie(response, session.rawToken, session.expiresAt);
  return response;
}
