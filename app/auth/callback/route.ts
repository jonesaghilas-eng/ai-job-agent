import { NextResponse } from 'next/server';
import { LOCAL_MODE } from '@/lib/local-mode';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** OAuth callback. In local mode there is no OAuth — redirect to the app. */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const next = url.searchParams.get('next') || '/';
  if (LOCAL_MODE) {
    return NextResponse.redirect(new URL(next, url.origin));
  }
  return NextResponse.redirect(new URL('/signin?error=auth', url.origin));
}
