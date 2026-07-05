import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { withUser } from '@/lib/with-tenant';
import { parsePreferences, sanitizePreferences } from '@/lib/preferences';
import crypto from 'crypto';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * The one-click session connector's pairing token. The browser extension stores it
 * once and uses it to push logged-in cookies to this account (see connector-import).
 * GET returns the existing token; POST rotates it.
 */
export async function GET() {
  return withUser(async (user) => {
    const prefs = parsePreferences(user.preferences_json);
    let token = prefs.apply_connector_token;
    if (!token) {
      token = `nxc_${crypto.randomBytes(24).toString('base64url')}`;
      await prisma.user.update({ where: { id: user.id }, data: { preferences_json: JSON.stringify(sanitizePreferences({ apply_connector_token: token }, prefs)) } });
    }
    return NextResponse.json({ success: true, token });
  });
}

export async function POST() {
  return withUser(async (user) => {
    const prefs = parsePreferences(user.preferences_json);
    const token = `nxc_${crypto.randomBytes(24).toString('base64url')}`;
    await prisma.user.update({ where: { id: user.id }, data: { preferences_json: JSON.stringify(sanitizePreferences({ apply_connector_token: token }, prefs)) } });
    return NextResponse.json({ success: true, token });
  });
}
