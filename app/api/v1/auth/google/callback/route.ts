import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import {
  completeOAuthTransaction,
  exchangeCodeForTokens,
  getPendingOAuthTransaction,
  getUserInfo,
  GOOGLE_REDIRECT_URI,
  validateIdToken,
} from '@/lib/google-oauth';
import {
  deleteGmailRefreshToken,
  writeGmailRefreshToken,
} from '@/lib/gmail-credentials';
import { runAsOperator } from '@/lib/tenant';
import { runWithTenant } from '@/lib/tenant';
import { syncCandidateMemory } from '@/lib/profile-memory';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID ?? '';
const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET?.trim() || undefined;
const REDIRECT_URI = GOOGLE_REDIRECT_URI;

function browserResult(ok: boolean, title: string, detail: string, status = 200) {
  const safeTitle = title.replace(/[<>&"']/g, '');
  const safeDetail = detail.replace(/[<>&"']/g, '');
  return new NextResponse(`<!doctype html><html lang="sv"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${safeTitle}</title><style>body{font:16px system-ui;background:#f7f7f5;color:#171715;display:grid;place-items:center;min-height:100vh;margin:0}.card{max-width:520px;background:white;border:1px solid #deded9;border-radius:18px;padding:32px;box-shadow:0 16px 50px #00000012}h1{font-size:24px;margin:0 0 12px}p{line-height:1.55;color:#5b5b55;margin:0}.ok{color:#08783e}.bad{color:#a52929}</style></head><body><main class="card"><h1 class="${ok ? 'ok' : 'bad'}">${safeTitle}</h1><p>${safeDetail}</p></main><script>if(${ok ? 'true' : 'false'})setTimeout(()=>window.close(),1200)</script></body></html>`, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'",
    },
  });
}

export async function GET(request: Request) {
  const url = new URL(request.url);
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  const providerError = url.searchParams.get('error');
  if (providerError) return browserResult(false, 'Google-anslutningen avbröts', providerError, 400);
  if (!code || !state || !GOOGLE_CLIENT_ID) {
    return browserResult(false, 'Anslutningen kunde inte slutföras', 'Kod, state eller Google-konfiguration saknas.', 400);
  }

  try {
    const transaction = await runAsOperator(() => getPendingOAuthTransaction(state));
    if (!transaction?.code_verifier) {
      return browserResult(false, 'Länken har gått ut', 'Starta anslutningen på nytt i Nexus.', 400);
    }
    const config = {
      clientId: GOOGLE_CLIENT_ID,
      clientSecret: GOOGLE_CLIENT_SECRET,
      redirectUri: transaction.redirect_uri || REDIRECT_URI,
    };
    const tokens = await exchangeCodeForTokens(config, code, transaction.code_verifier);
    if (!tokens.id_token) throw new Error('Google returned no OIDC identity token');
    const claims = await validateIdToken(tokens.id_token, config, transaction.nonce ?? undefined);
    if (!claims.email || claims.email_verified !== true) throw new Error('Google email is not verified');

    const info = await getUserInfo(tokens.access_token);
    if (info.sub !== claims.sub || info.email.toLowerCase() !== claims.email.toLowerCase()) {
      throw new Error('Google identity responses do not match');
    }

    let userId: string;
    let identityId: string;
    if (transaction.purpose === 'REAUTH') {
      if (!transaction.user_id) throw new Error('Google reauthentication is not bound to a Nexus profile');
      const resolved = await runAsOperator(async () => prisma.$transaction(async (db) => {
        const owner = await db.user.findUnique({ where: { id: transaction.user_id! } });
        if (!owner || owner.is_quarantined || !owner.google_sub || owner.google_sub !== info.sub) {
          throw new Error('Välj Google-kontot som hör till den valda Nexus-profilen');
        }
        const identity = await db.externalIdentity.findUnique({
          where: { provider_sub: { provider: 'google', sub: info.sub } },
        });
        if (!identity || identity.user_id !== owner.id) throw new Error('Google-identiteten är inte kopplad till den här profilen');
        await db.externalIdentity.update({
          where: { id: identity.id },
          data: { email: info.email.toLowerCase(), name: info.name, picture: info.picture, last_login_at: new Date() },
        });
        return { userId: owner.id, identityId: identity.id };
      }));
      userId = resolved.userId;
      identityId = resolved.identityId;
    } else if (transaction.purpose === 'GMAIL') {
      if (!transaction.user_id) throw new Error('Gmail connection is not bound to a Nexus profile');
      const owner = await runAsOperator(() => prisma.user.findUnique({ where: { id: transaction.user_id! } }));
      if (!owner?.google_sub || owner.google_sub !== info.sub) {
        await runAsOperator(() => prisma.integrationConnection.upsert({
          where: {
            user_id_kind_external_sub: {
              user_id: transaction.user_id!,
              kind: 'GMAIL',
              external_sub: info.sub,
            },
          },
          create: {
            user_id: transaction.user_id!,
            kind: 'GMAIL',
            provider: 'google',
            external_sub: info.sub,
            status: 'WRONG_ACCOUNT',
            scopes: transaction.scope,
            metadata: { email: info.email },
            last_error: 'GOOGLE_SUBJECT_MISMATCH',
          },
          update: { status: 'WRONG_ACCOUNT', last_error: 'GOOGLE_SUBJECT_MISMATCH' },
        }));
        throw new Error('Välj samma Google-konto som hör till den aktiva Nexus-profilen');
      }
      const identity = await runAsOperator(() => prisma.externalIdentity.findUnique({
        where: { provider_sub: { provider: 'google', sub: info.sub } },
      }));
      if (!identity || identity.user_id !== owner.id) throw new Error('Google identity is not linked to this profile');
      userId = owner.id;
      identityId = identity.id;
    } else if (transaction.purpose === 'LINK_IDENTITY') {
      if (!transaction.user_id) throw new Error('Google identity link is not bound to a Nexus profile');
      const resolved = await runAsOperator(() => prisma.$transaction(async (db) => {
        const owner = await db.user.findUnique({ where: { id: transaction.user_id! } });
        if (!owner || owner.is_quarantined) throw new Error('Nexus profile is unavailable');
        if (owner.google_sub && owner.google_sub !== info.sub) {
          throw new Error('Profilen är redan verifierad med ett annat Google-konto');
        }
        const existingIdentity = await db.externalIdentity.findUnique({
          where: { provider_sub: { provider: 'google', sub: info.sub } },
        });
        if (existingIdentity && existingIdentity.user_id !== owner.id) {
          throw new Error('Google-kontot tillhör redan en annan Nexus-profil');
        }
        const identity = await db.externalIdentity.upsert({
          where: { provider_sub: { provider: 'google', sub: info.sub } },
          create: {
            user_id: owner.id,
            provider: 'google',
            sub: info.sub,
            email: info.email.toLowerCase(),
            name: info.name,
            picture: info.picture,
            id_token: null,
            last_login_at: new Date(),
          },
          update: {
            email: info.email.toLowerCase(),
            name: info.name,
            picture: info.picture,
            id_token: null,
            last_login_at: new Date(),
          },
        });
        await db.user.update({
          where: { id: owner.id },
          data: {
            email: info.email.toLowerCase(),
            name: info.name ?? owner.name,
            google_sub: info.sub,
            google_email: info.email.toLowerCase(),
            google_name: info.name,
            google_picture: info.picture,
          },
        });
        return { userId: owner.id, identityId: identity.id };
      }));
      userId = resolved.userId;
      identityId = resolved.identityId;
    } else {
      const resolved = await runAsOperator(async () => prisma.$transaction(async (db) => {
        const existingIdentity = await db.externalIdentity.findUnique({
          where: { provider_sub: { provider: 'google', sub: info.sub } },
        });
        let owner = existingIdentity
          ? await db.user.findUniqueOrThrow({ where: { id: existingIdentity.user_id } })
          : await db.user.findUnique({ where: { email: info.email.toLowerCase() } });
        if (owner?.google_sub && owner.google_sub !== info.sub) {
          throw new Error('Email address is already linked to another Google identity');
        }
        if (!owner) {
          owner = await db.user.create({
            data: {
              email: info.email.toLowerCase(),
              name: info.name ?? '',
            },
          });
        }
        const identity = await db.externalIdentity.upsert({
          where: { provider_sub: { provider: 'google', sub: info.sub } },
          create: {
            user_id: owner.id,
            provider: 'google',
            sub: info.sub,
            email: info.email.toLowerCase(),
            name: info.name,
            picture: info.picture,
            id_token: null,
            last_login_at: new Date(),
          },
          update: {
            email: info.email.toLowerCase(),
            name: info.name,
            picture: info.picture,
            id_token: null,
            last_login_at: new Date(),
          },
        });
        await db.user.update({
          where: { id: owner.id },
          data: {
            email: info.email.toLowerCase(),
            name: info.name ?? owner.name,
            google_sub: info.sub,
            google_email: info.email.toLowerCase(),
            google_name: info.name,
            google_picture: info.picture,
          },
        });
        return { userId: owner.id, identityId: identity.id };
      }));
      userId = resolved.userId;
      identityId = resolved.identityId;
    }

    if (transaction.purpose === 'GMAIL' || transaction.purpose === 'BOTH') {
      if (!tokens.refresh_token) throw new Error('Google returned no refresh token; remove Nexus access in Google and try again');
      const keychainRef = await writeGmailRefreshToken(userId, info.sub, tokens.refresh_token);
      try {
        await runAsOperator(() => prisma.integrationConnection.upsert({
          where: {
            user_id_kind_external_sub: { user_id: userId, kind: 'GMAIL', external_sub: info.sub },
          },
          create: {
            user_id: userId,
            kind: 'GMAIL',
            provider: 'google',
            external_sub: info.sub,
            status: 'HEALTHY',
            scopes: transaction.scope,
            keychain_ref: keychainRef,
            metadata: { email: info.email, connectedAt: new Date().toISOString() },
            last_health_check_at: new Date(),
          },
          update: {
            status: 'HEALTHY',
            scopes: transaction.scope,
            keychain_ref: keychainRef,
            metadata: { email: info.email, connectedAt: new Date().toISOString() },
            last_health_check_at: new Date(),
            last_error: null,
          },
        }));
        await runAsOperator(() => prisma.user.update({
          where: { id: userId },
          data: { gmail_email: info.email.toLowerCase(), gmail_refresh_token: null },
        }));
      } catch (error) {
        await deleteGmailRefreshToken(keychainRef).catch(() => {});
        throw error;
      }
    }

    if (!(await runAsOperator(() => completeOAuthTransaction(transaction.id, userId)))) {
      throw new Error('OAuth transaction was already consumed');
    }
    const currentUser = await runAsOperator(() => prisma.user.findUniqueOrThrow({ where: { id: userId } }));
    await runWithTenant(userId, () => syncCandidateMemory(currentUser));
    void identityId;
    return browserResult(true, 'Klart — återgå till Nexus', transaction.purpose === 'GMAIL'
      ? `Gmail för ${info.email} är ansluten.`
      : `Profilen ${info.email} är verifierad.`);
  } catch (error) {
    return browserResult(false, 'Anslutningen misslyckades', error instanceof Error ? error.message : 'Okänt fel', 400);
  }
}
