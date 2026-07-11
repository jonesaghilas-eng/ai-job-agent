import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getCurrentUser } from '@/lib/auth';
import { accessTokenFor, gmailConfigured } from '@/lib/apply/gmail';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET() {
  const user = await getCurrentUser();
  if (!gmailConfigured()) {
    return NextResponse.json({ success: true, configured: false, connected: false, healthy: false });
  }
  if (!user.gmail_refresh_token) {
    return NextResponse.json({ success: true, configured: true, connected: false, healthy: false });
  }

  try {
    const accessToken = await accessTokenFor(user.gmail_refresh_token);
    const [tokenInfoResponse, profileResponse] = await Promise.all([
      fetch(`https://oauth2.googleapis.com/tokeninfo?access_token=${encodeURIComponent(accessToken)}`, { cache: 'no-store' }),
      fetch('https://gmail.googleapis.com/gmail/v1/users/me/profile', {
        headers: { Authorization: `Bearer ${accessToken}` },
        cache: 'no-store',
      }),
    ]);
    if (!tokenInfoResponse.ok || !profileResponse.ok) {
      const status = !profileResponse.ok ? profileResponse.status : tokenInfoResponse.status;
      return NextResponse.json({ success: true, configured: true, connected: true, healthy: false, needsReconnect: true, status });
    }
    const tokenInfo = await tokenInfoResponse.json() as { scope?: string; email?: string };
    const gmailProfile = await profileResponse.json() as { emailAddress?: string; messagesTotal?: number };
    const scopes = (tokenInfo.scope ?? '').split(/\s+/).filter(Boolean);
    const canRead = scopes.some((scope) => /gmail\.readonly|gmail\.modify|mail\.google/.test(scope));
    const canSend = scopes.some((scope) => /gmail\.send|mail\.google/.test(scope));
    return NextResponse.json({
      success: true,
      configured: true,
      connected: true,
      healthy: canRead && canSend,
      email: gmailProfile.emailAddress ?? tokenInfo.email ?? user.gmail_email ?? null,
      canRead,
      canSend,
      messagesTotal: gmailProfile.messagesTotal ?? null,
      needsReconnect: !canRead || !canSend,
    });
  } catch (error) {
    return NextResponse.json({
      success: true,
      configured: true,
      connected: true,
      healthy: false,
      needsReconnect: true,
      error: error instanceof Error ? error.message.split('\n')[0] : 'Gmail-kontrollen misslyckades',
    });
  }
}

export async function DELETE() {
  const user = await getCurrentUser();
  await prisma.user.update({ where: { id: user.id }, data: { gmail_refresh_token: null, gmail_email: null } });
  return NextResponse.json({ success: true });
}
