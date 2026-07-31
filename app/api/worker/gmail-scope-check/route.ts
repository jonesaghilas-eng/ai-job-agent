import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { accessTokenFor } from '@/lib/apply/gmail';
import { gmailCredentialFor } from '@/lib/gmail-credentials';
import { runAsOperator } from '@/lib/tenant';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;
  const userId = new URL(req.url).searchParams.get('userId');
  if (!userId) return NextResponse.json({ connected: false, error: 'userId required' }, { status: 400 });

  const owner = await runAsOperator(() => prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, google_sub: true, email: true, gmail_email: true, gmail_refresh_token: true },
  }));
  const credential = owner ? await runAsOperator(() => gmailCredentialFor(owner)) : null;
  if (!owner || !credential) {
    return NextResponse.json({ connected: false, error: 'No healthy Keychain-backed Gmail connection' });
  }
  try {
    const token = await accessTokenFor(credential.refreshToken);
    const res = await fetch(`https://oauth2.googleapis.com/tokeninfo?access_token=${encodeURIComponent(token)}`);
    const info = await res.json().catch(() => ({})) as { scope?: string; email?: string; expires_in?: string };
    const scopes = (info.scope ?? '').split(/\s+/).filter(Boolean);
    return NextResponse.json({
      connected: res.ok,
      email: info.email ?? owner.gmail_email,
      canRead: scopes.some((scope) => /gmail\.readonly|gmail\.modify|mail\.google/.test(scope)),
      canSend: scopes.some((scope) => /gmail\.send|mail\.google/.test(scope)),
      scopes,
    });
  } catch (error) {
    return NextResponse.json({ connected: true, error: error instanceof Error ? error.message : 'token check failed' });
  }
}
