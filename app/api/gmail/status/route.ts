import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getCurrentUser } from '@/lib/auth';
import { accessTokenFor, gmailConfigured } from '@/lib/apply/gmail';
import { deleteGmailRefreshToken, gmailCredentialFor } from '@/lib/gmail-credentials';
import { mutatePreferences } from '@/lib/preferences-store';
import { runWithTenant } from '@/lib/tenant';
import { upsertHeartbeat } from '@/lib/ops/heartbeats';
import { runtimeConfig } from '@/lib/runtime-config';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function reportGmailStatus(
  userId: string,
  status: 'HEALTHY' | 'DEGRADED' | 'STOPPED',
  success: boolean,
  error: string | null,
  details: Record<string, unknown>,
) {
  const config = runtimeConfig();
  await runWithTenant(userId, () => upsertHeartbeat(userId, {
    service: 'gmail',
    instanceId: `gmail:${userId}`,
    status,
    success,
    error,
    buildSha: config.buildSha,
    configHash: config.configHash,
    details,
  })).catch(() => {});
}

export async function GET() {
  const user = await getCurrentUser();
  return runWithTenant(user.id, async () => {
  if (!gmailConfigured()) {
    await reportGmailStatus(user.id, 'DEGRADED', false, 'GOOGLE_OAUTH_NOT_CONFIGURED', { configured: false });
    return NextResponse.json({ success: true, configured: false, connected: false, healthy: false });
  }
  const credential = await gmailCredentialFor(user);
  if (!credential) {
    await reportGmailStatus(user.id, 'DEGRADED', false, 'GMAIL_NOT_CONNECTED', { configured: true, connected: false });
    return NextResponse.json({ success: true, configured: true, connected: false, healthy: false });
  }

  try {
    const accessToken = await accessTokenFor(credential.refreshToken);
    const [tokenInfoResponse, profileResponse] = await Promise.all([
      fetch(`https://oauth2.googleapis.com/tokeninfo?access_token=${encodeURIComponent(accessToken)}`, { cache: 'no-store' }),
      fetch('https://gmail.googleapis.com/gmail/v1/users/me/profile', {
        headers: { Authorization: `Bearer ${accessToken}` },
        cache: 'no-store',
      }),
    ]);
    if (!tokenInfoResponse.ok || !profileResponse.ok) {
      const status = !profileResponse.ok ? profileResponse.status : tokenInfoResponse.status;
      await reportGmailStatus(user.id, 'DEGRADED', false, `GMAIL_HTTP_${status}`, { configured: true, connected: true, httpStatus: status });
      return NextResponse.json({ success: true, configured: true, connected: true, healthy: false, needsReconnect: true, status });
    }
    const tokenInfo = await tokenInfoResponse.json() as { scope?: string; email?: string };
    const gmailProfile = await profileResponse.json() as { emailAddress?: string; messagesTotal?: number };
    const scopes = (tokenInfo.scope ?? '').split(/\s+/).filter(Boolean);
    const canRead = scopes.some((scope) => /gmail\.readonly|gmail\.modify|mail\.google/.test(scope));
    const canSend = scopes.some((scope) => /gmail\.send|mail\.google/.test(scope));
    const resolvedEmail = gmailProfile.emailAddress ?? tokenInfo.email ?? user.gmail_email ?? '';
    if (resolvedEmail) {
      const currentEmail = user.gmail_email ?? '';
      if (currentEmail !== resolvedEmail) {
        await prisma.user.update({ where: { id: user.id }, data: { gmail_email: resolvedEmail } });
      }
      await mutatePreferences(user.id, (current) => {
        if (current.google_profile.email === resolvedEmail && current.google_profile.name === user.name) {
          return current;
        }
        return {
          ...current,
          google_profile: {
            email: resolvedEmail,
            name: user.name,
            picture: current.google_profile.picture,
            synced_at: new Date().toISOString(),
          },
        };
      });
    }
    const healthy = canRead && canSend;
    await reportGmailStatus(
      user.id,
      healthy ? 'HEALTHY' : 'DEGRADED',
      healthy,
      healthy ? null : 'GMAIL_REQUIRED_SCOPES_MISSING',
      { configured: true, connected: true, email: resolvedEmail || null, canRead, canSend, messagesTotal: gmailProfile.messagesTotal ?? null },
    );
    return NextResponse.json({
      success: true,
      configured: true,
      connected: true,
      healthy,
      email: resolvedEmail || null,
      canRead,
      canSend,
      messagesTotal: gmailProfile.messagesTotal ?? null,
      needsReconnect: !canRead || !canSend,
      checkedAt: new Date().toISOString(),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message.split('\n')[0] : 'Gmail-kontrollen misslyckades';
    await reportGmailStatus(user.id, 'DEGRADED', false, message, { configured: true, connected: true });
    return NextResponse.json({
      success: true,
      configured: true,
      connected: true,
      healthy: false,
      needsReconnect: true,
      error: message,
      checkedAt: new Date().toISOString(),
    });
  }
  });
}

export async function DELETE() {
  const user = await getCurrentUser();
  return runWithTenant(user.id, async () => {
  const connections = await prisma.integrationConnection.findMany({
    where: { user_id: user.id, kind: 'GMAIL' },
  });
  for (const connection of connections) {
    await deleteGmailRefreshToken(connection.keychain_ref).catch(() => {});
  }
  await prisma.integrationConnection.updateMany({
    where: { user_id: user.id, kind: 'GMAIL' },
    data: { status: 'REVOKED', last_error: 'USER_DISCONNECTED' },
  });
  await prisma.user.update({ where: { id: user.id }, data: { gmail_refresh_token: null, gmail_email: null } });
  await reportGmailStatus(user.id, 'STOPPED', false, 'GMAIL_DISCONNECTED', { configured: gmailConfigured(), connected: false });
  return NextResponse.json({ success: true });
  });
}
