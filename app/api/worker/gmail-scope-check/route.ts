import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { accessTokenFor } from '@/lib/apply/gmail';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Diagnostic: what scopes does the owner's stored Gmail token actually have?
 * Definitively answers "did the read-access reconnect take" without touching the
 * user's browser — refreshes the token and asks Google's tokeninfo.
 */
export async function GET(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;

  const owner = await prisma.user.findFirst({
    where: { gmail_refresh_token: { not: null } },
    orderBy: { created_at: 'asc' },
    select: { email: true, gmail_email: true, gmail_refresh_token: true },
  });
  if (!owner?.gmail_refresh_token) {
    return NextResponse.json({ connected: false, error: 'No stored Gmail token' });
  }
  try {
    const token = await accessTokenFor(owner.gmail_refresh_token);
    const res = await fetch(`https://oauth2.googleapis.com/tokeninfo?access_token=${encodeURIComponent(token)}`);
    const info = await res.json().catch(() => ({})) as { scope?: string; email?: string; expires_in?: string };
    const scopes = (info.scope ?? '').split(/\s+/).filter(Boolean);
    return NextResponse.json({
      connected: true,
      email: info.email ?? owner.gmail_email,
      canRead: scopes.some((s) => /gmail\.readonly|gmail\.modify|mail\.google/.test(s)),
      canSend: scopes.some((s) => /gmail\.send/.test(s)),
      scopes,
    });
  } catch (e) {
    return NextResponse.json({ connected: true, error: e instanceof Error ? e.message : 'token check failed' });
  }
}
