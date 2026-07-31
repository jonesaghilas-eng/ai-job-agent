/**
 * POST /api/v1/auth/logout
 *
 * Logs out the current session. Invalidates the session token.
 */
import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import { getCurrentUser, hashSessionToken, SESSION_COOKIE } from '@/lib/auth';
import { prisma } from '@/lib/db';
import { runWithTenant } from '@/lib/tenant';

export async function POST() {
  try {
    const user = await getCurrentUser();
    const rawToken = (await cookies()).get(SESSION_COOKIE)?.value;
    if (rawToken) {
      await runWithTenant(user.id, () => prisma.userSession.deleteMany({
        where: { user_id: user.id, session_token: hashSessionToken(rawToken) },
      }));
    }
    const response = NextResponse.json({ success: true });
    response.cookies.delete(SESSION_COOKIE);
    return response;
  } catch (error) {
    return NextResponse.json(
      { error: (error as Error).message },
      { status: 500 },
    );
  }
}
