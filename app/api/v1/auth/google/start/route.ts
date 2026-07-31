/**
 * POST /api/v1/auth/google/start
 *
 * Initiates Google OAuth flow with PKCE. Returns an authorization URL.
 *
 * Body: { purpose: "IDENTITY" | "LINK_IDENTITY" | "GMAIL" | "BOTH" }
 */
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { getCurrentUser, hasDesktopBootstrapRequest } from '@/lib/auth';
import {
  buildAuthUrl,
  createOAuthTransaction,
  detectRedirectUriMismatch,
  generateCodeVerifier,
  generateCodeChallenge,
  generateState,
  generateNonce,
  GOOGLE_REDIRECT_URI,
  IDENTITY_SCOPES,
  GMAIL_SCOPES,
  FULL_SCOPES,
} from '@/lib/google-oauth';
import { runAsOperator, runWithTenant } from '@/lib/tenant';

const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID ?? '';
const REDIRECT_URI = GOOGLE_REDIRECT_URI;

/**
 * A Gmail grant changes capabilities on the already active profile and must
 * therefore have a session. Profile selection happens before a session exists:
 * the native Keychain bootstrap plus the explicit profile id is its authority,
 * and the callback still proves the matching Google subject before it creates
 * a session. Keeping those two cases separate prevents the sign-in screen
 * from deadlocking a returning user at "PROFILE_SESSION_REQUIRED".
 */
export function googleStartNeedsCurrentSession(
  purpose: 'IDENTITY' | 'LINK_IDENTITY' | 'REAUTH' | 'GMAIL' | 'BOTH',
): boolean {
  return purpose === 'GMAIL';
}

const startSchema = z.object({
  purpose: z.enum(['IDENTITY', 'LINK_IDENTITY', 'REAUTH', 'GMAIL', 'BOTH']).default('IDENTITY'),
  // Profile selection happens before a browser session exists. This ID is
  // accepted only from the authenticated native desktop bootstrap channel and
  // is subsequently bound to the Google subject in the callback.
  profileId: z.string().uuid().optional(),
});

export async function POST(request: Request) {
  try {
    if (!GOOGLE_CLIENT_ID) {
      return NextResponse.json(
        { error: 'GOOGLE_CLIENT_ID not configured' },
        { status: 500 },
      );
    }

    const body = startSchema.parse(await request.json().catch(() => ({})));
    // LINK_IDENTITY/REAUTH profile selection and Gmail access are all bound to
    // a specific local profile. They require the native desktop bootstrap;
    // generic IDENTITY/BOTH remains the explicit new-profile flow.
    const needsExistingProfile = body.purpose === 'GMAIL' || body.purpose === 'LINK_IDENTITY' || body.purpose === 'REAUTH';
    if (needsExistingProfile && !(await hasDesktopBootstrapRequest())) {
      return NextResponse.json({ error: 'NATIVE_BOOTSTRAP_REQUIRED' }, { status: 401 });
    }
    const currentUser = googleStartNeedsCurrentSession(body.purpose)
      ? await getCurrentUser()
      : null;
    const selectedProfileId = body.purpose === 'LINK_IDENTITY' || body.purpose === 'REAUTH'
      ? body.profileId
      : undefined;
    if ((body.purpose === 'REAUTH' || body.purpose === 'LINK_IDENTITY') && !selectedProfileId) {
      return NextResponse.json({ error: 'PROFILE_ID_REQUIRED' }, { status: 400 });
    }
    const user = selectedProfileId
      ? await runAsOperator(async () => {
          const profile = await (await import('@/lib/db')).prisma.user.findUnique({ where: { id: selectedProfileId } });
          if (!profile || profile.is_quarantined) throw new Error('PROFILE_UNAVAILABLE');
          if (body.purpose === 'REAUTH' && !profile.google_sub) throw new Error('PROFILE_IDENTITY_NOT_LINKED');
          return profile;
        })
      : currentUser;
    if (googleStartNeedsCurrentSession(body.purpose) && !user) {
      return NextResponse.json({ error: 'PROFILE_SESSION_REQUIRED' }, { status: 401 });
    }

    const scope = body.purpose === 'IDENTITY'
      || body.purpose === 'LINK_IDENTITY'
      || body.purpose === 'REAUTH'
      ? IDENTITY_SCOPES
      : body.purpose === 'GMAIL'
        ? GMAIL_SCOPES
        : FULL_SCOPES;

    const state = generateState();
    const codeVerifier = generateCodeVerifier();
    const codeChallenge = generateCodeChallenge(codeVerifier);
    const nonce = generateNonce();

    const createTransaction = () => createOAuthTransaction({
      userId: user?.id,
      scope,
      purpose: body.purpose,
      redirectUri: REDIRECT_URI,
      codeVerifier,
      state,
      nonce,
    });
    if (user) await runWithTenant(user.id, createTransaction);
    else await runAsOperator(createTransaction);

    const config = { clientId: GOOGLE_CLIENT_ID, redirectUri: REDIRECT_URI };
    if (await detectRedirectUriMismatch(config)) {
      return NextResponse.json(
        {
          error: `Google-inloggningen är felkonfigurerad: omdirigeringsadressen ${REDIRECT_URI} är inte registrerad för OAuth-klienten i Google Cloud Console. Öppna console.cloud.google.com → APIs & Services → Credentials → OAuth-klienten och lägg till adressen under "Authorized redirect URIs" exakt som den står här, spara och försök igen.`,
          code: 'GOOGLE_REDIRECT_URI_MISMATCH',
          redirectUri: REDIRECT_URI,
        },
        { status: 502 },
      );
    }
    const offlineAccess = body.purpose === 'GMAIL' || body.purpose === 'BOTH';
    const authUrl = buildAuthUrl(config, { state, codeChallenge, nonce, scope, offlineAccess });

    return NextResponse.json({ authUrl, state });
  } catch (error) {
    return NextResponse.json(
      { error: (error as Error).message },
      { status: 500 },
    );
  }
}
