import { NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { prisma } from '@/lib/db';
import { encryptSecret } from '@/lib/crypto';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Supabase OAuth redirect target: exchange the code for a session, then go on. */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const code = url.searchParams.get('code');
  const next = url.searchParams.get('next') || '/';

  if (code) {
    const supabase = await createClient();
    const { data, error } = await supabase.auth.exchangeCodeForSession(code);
    if (!error) {
      // If this OAuth round granted Gmail (offline) access, persist the Google
      // refresh token (encrypted) so the agent can send from the user's Gmail.
      const refresh = data.session?.provider_refresh_token;
      const email = data.session?.user?.email;
      if (refresh && email) {
        try {
          await prisma.user.update({
            where: { email },
            data: { gmail_refresh_token: encryptSecret(refresh), gmail_email: email },
          });
        } catch (e) {
          console.error('Failed to store Gmail refresh token:', e);
        }
      }
      return NextResponse.redirect(new URL(next, url.origin));
    }
  }
  return NextResponse.redirect(new URL('/signin?error=auth', url.origin));
}
