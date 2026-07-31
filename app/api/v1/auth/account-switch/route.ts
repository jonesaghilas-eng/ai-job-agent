import { NextResponse } from 'next/server';
import { z } from 'zod';
import { createUserSession, hasDesktopBootstrapRequest, setSessionCookie } from '@/lib/auth';
import { prisma } from '@/lib/db';
import { runAsOperator } from '@/lib/tenant';

const switchSchema = z.object({ userId: z.string().uuid() });

/** Explicit local profile switch. This creates a new tenant-bound session; it
 * never rewrites one User row to impersonate a different Google identity. */
export async function POST(request: Request) {
  if (!(await hasDesktopBootstrapRequest())) {
    return NextResponse.json({ error: 'NATIVE_BOOTSTRAP_REQUIRED' }, { status: 401 });
  }
  const parsed = switchSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: 'INVALID_PROFILE' }, { status: 400 });
  const profile = await runAsOperator(() => prisma.user.findUnique({ where: { id: parsed.data.userId } }));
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
