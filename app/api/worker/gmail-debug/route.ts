import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { accessTokenFor } from '@/lib/apply/gmail';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { gmailCredentialFor } from '@/lib/gmail-credentials';
import { runAsOperator } from '@/lib/tenant';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function authorized(req: Request): Response | null {
  return checkWorkerAuth(req);
}

function redact(value: string): string {
  return value.length > 700 ? `${value.slice(0, 700)}…` : value;
}

export async function GET(req: Request) {
  const unauthorized = authorized(req);
  if (unauthorized) return unauthorized;

  const url = new URL(req.url);
  const email = url.searchParams.get('email')?.toLowerCase().trim();
  if (!email) return NextResponse.json({ error: 'email required' }, { status: 400 });

  const user = await prisma.user.findFirst({
    where: { OR: [{ email }, { gmail_email: email }] },
    select: { id: true, google_sub: true, email: true, gmail_email: true, gmail_refresh_token: true },
  });

  const credential = user ? await runAsOperator(() => gmailCredentialFor(user)) : null;
  if (!user || !credential) {
    return NextResponse.json({ success: true, user: user ?? null, connected: false });
  }

  try {
    const accessToken = await accessTokenFor(credential.refreshToken);
    const tokenInfo = await fetch(`https://oauth2.googleapis.com/tokeninfo?access_token=${encodeURIComponent(accessToken)}`);
    const tokenText = await tokenInfo.text();
    const tokenJson = (() => {
      try { return JSON.parse(tokenText) as { scope?: string; expires_in?: string; audience?: string; issued_to?: string }; }
      catch { return null; }
    })();
    const scopes = (tokenJson?.scope ?? '').split(/\s+/).filter(Boolean).sort();

    const profile = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/profile', {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    const profileText = await profile.text();

    return NextResponse.json({
      success: true,
      connected: true,
      user: { id: user.id, email: user.email, gmail_email: user.gmail_email },
      tokenInfo: {
        ok: tokenInfo.ok,
        status: tokenInfo.status,
        scopes,
        hasGmailSend: scopes.includes('https://www.googleapis.com/auth/gmail.send'),
        hasGmailReadonly: scopes.includes('https://www.googleapis.com/auth/gmail.readonly'),
        hasGmailModify: scopes.includes('https://www.googleapis.com/auth/gmail.modify'),
        hasMailGoogleReadonly: scopes.includes('https://mail.google.com/'),
        expiresIn: tokenJson?.expires_in ?? null,
        audience: tokenJson?.audience ?? tokenJson?.issued_to ?? null,
      },
      gmailProfile: {
        ok: profile.ok,
        status: profile.status,
        body: redact(profileText),
      },
    });
  } catch (error) {
    return NextResponse.json({
      success: false,
      user: { id: user.id, email: user.email, gmail_email: user.gmail_email },
      error: error instanceof Error ? error.message : 'gmail debug failed',
    }, { status: 500 });
  }
}
