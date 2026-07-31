/**
 * GET /api/v1/integrations/gmail
 *   Get Gmail connection status
 *
 * POST /api/v1/integrations/gmail
 *   Initiate Gmail OAuth connection (separate from identity)
 *
 * DELETE /api/v1/integrations/gmail
 *   Revoke Gmail connection
 */
import { NextResponse } from 'next/server';
import { withUser } from '@/lib/with-tenant';
import { prisma } from '@/lib/db';
import {
  buildAuthUrl,
  createOAuthTransaction,
  detectRedirectUriMismatch,
  generateCodeVerifier,
  generateCodeChallenge,
  generateState,
  generateNonce,
  GMAIL_SCOPES,
  GOOGLE_REDIRECT_URI,
  refreshAccessToken,
  revokeToken,
} from '@/lib/google-oauth';
import { deleteGmailRefreshToken, gmailCredentialFor } from '@/lib/gmail-credentials';

const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID ?? '';
const REDIRECT_URI = GOOGLE_REDIRECT_URI;

export async function GET() {
  try {
    return withUser(async (user) => {
    if (!user.google_sub) {
      return NextResponse.json({ connected: false, status: 'IDENTITY_REQUIRED', email: null });
    }

    const conn = await prisma.integrationConnection.findFirst({
      where: { user_id: user.id, kind: 'GMAIL', external_sub: user.google_sub },
      orderBy: { updated_at: 'desc' },
    });

    const credential = await gmailCredentialFor(user);
    if (!conn || !credential) {
      return NextResponse.json({
        connected: false,
        status: conn?.status ?? 'NOT_CONNECTED',
        email: null,
      });
    }

    // Check health: verify token is still valid
    let healthy = false;
    if (conn.status === 'HEALTHY') {
      try {
        await refreshAccessToken(
          { clientId: GOOGLE_CLIENT_ID, clientSecret: process.env.GOOGLE_CLIENT_SECRET, redirectUri: REDIRECT_URI },
          credential.refreshToken,
        );
        healthy = true;
        await prisma.integrationConnection.update({
          where: { id: conn.id },
          data: { last_health_check_at: new Date(), last_error: null },
        });
      } catch {
        healthy = false;
        await prisma.integrationConnection.update({
          where: { id: conn.id },
          data: { status: 'EXPIRED', last_error: 'TOKEN_REFRESH_FAILED', last_health_check_at: new Date() },
        });
      }
    }

    return NextResponse.json({
      connected: healthy,
      status: healthy ? 'HEALTHY' : 'EXPIRED',
      email: conn.metadata
        ? (conn.metadata as Record<string, unknown>).email as string
        : user.gmail_email,
      scopes: conn.scopes,
      lastHealthCheck: conn.last_health_check_at,
    });
    });
  } catch (error) {
    return NextResponse.json(
      { error: (error as Error).message },
      { status: 500 },
    );
  }
}

export async function POST() {
  try {
    if (!GOOGLE_CLIENT_ID) {
      return NextResponse.json(
        { error: 'GOOGLE_CLIENT_ID not configured' },
        { status: 500 },
      );
    }

    return withUser(async (user) => {
    if (!user.google_sub) {
      return NextResponse.json({ error: 'Verifiera Google-identiteten innan Gmail kopplas.' }, { status: 409 });
    }

    // Check if already connected
    const existing = await prisma.integrationConnection.findFirst({
      where: { user_id: user.id, kind: 'GMAIL', status: 'HEALTHY', external_sub: user.google_sub },
    });

    if (existing && await gmailCredentialFor(user)) {
      return NextResponse.json({
        alreadyConnected: true,
        email: existing.metadata
          ? (existing.metadata as Record<string, unknown>).email
          : null,
      });
    }

    const state = generateState();
    const codeVerifier = generateCodeVerifier();
    const codeChallenge = generateCodeChallenge(codeVerifier);
    const nonce = generateNonce();

    await createOAuthTransaction({
      userId: user.id,
      scope: GMAIL_SCOPES,
      purpose: 'GMAIL',
      redirectUri: REDIRECT_URI,
      codeVerifier,
      state,
      nonce,
    });

    const config = { clientId: GOOGLE_CLIENT_ID, clientSecret: process.env.GOOGLE_CLIENT_SECRET, redirectUri: REDIRECT_URI };
    if (await detectRedirectUriMismatch(config)) {
      return NextResponse.json(
        {
          error: `Google-anslutningen är felkonfigurerad: omdirigeringsadressen ${REDIRECT_URI} är inte registrerad för OAuth-klienten i Google Cloud Console. Lägg till den under "Authorized redirect URIs" och försök igen.`,
          code: 'GOOGLE_REDIRECT_URI_MISMATCH',
          redirectUri: REDIRECT_URI,
        },
        { status: 502 },
      );
    }
    const authUrl = buildAuthUrl(config, {
      state,
      codeChallenge,
      nonce,
      scope: GMAIL_SCOPES,
      offlineAccess: true,
    });

    return NextResponse.json({ authUrl, state });
    });
  } catch (error) {
    return NextResponse.json(
      { error: (error as Error).message },
      { status: 500 },
    );
  }
}

export async function DELETE() {
  try {
    return withUser(async (user) => {

    const connections = await prisma.integrationConnection.findMany({
      where: { user_id: user.id, kind: 'GMAIL' },
    });
    for (const connection of connections) {
      if (connection.status === 'HEALTHY') {
        const credential = await gmailCredentialFor(user);
        if (credential) {
          try {
            const token = await refreshAccessToken(
              { clientId: GOOGLE_CLIENT_ID, clientSecret: process.env.GOOGLE_CLIENT_SECRET, redirectUri: REDIRECT_URI },
              credential.refreshToken,
            );
            await revokeToken(token.access_token).catch(() => {});
          } catch {
            // Local revocation remains authoritative even if Google is offline.
          }
        }
      }
      await deleteGmailRefreshToken(connection.keychain_ref).catch(() => {});
    }
    await prisma.integrationConnection.updateMany({
      where: { user_id: user.id, kind: 'GMAIL' },
      data: { status: 'REVOKED', last_error: 'User revoked access' },
    });

    // Clear legacy Gmail fields
    await prisma.user.update({
      where: { id: user.id },
      data: {
        gmail_email: null,
        gmail_refresh_token: null,
      },
    });

    return NextResponse.json({ success: true });
    });
  } catch (error) {
    return NextResponse.json(
      { error: (error as Error).message },
      { status: 500 },
    );
  }
}
