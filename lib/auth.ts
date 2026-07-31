import type { User } from '@prisma/client';
import { createHash, randomBytes } from 'node:crypto';
import { cookies, headers } from 'next/headers';
import type { NextResponse } from 'next/server';
import { prisma } from './db';
import { hasValidDesktopBootstrap } from './request-security';
import { runAsOperator, runWithTenant, setTenant } from './tenant';

export const SESSION_COOKIE = 'nexus_user_session';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export class AuthenticationError extends Error {
  readonly code = 'UNAUTHENTICATED';
  readonly status = 401;

  constructor() {
    super('UNAUTHENTICATED');
    this.name = 'AuthenticationError';
  }
}

export function hashSessionToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export async function hasDesktopBootstrapRequest(): Promise<boolean> {
  try {
    return hasValidDesktopBootstrap(await headers());
  } catch {
    return false;
  }
}

export async function createUserSession(userId: string, identityId?: string | null) {
  const rawToken = randomBytes(48).toString('base64url');
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
  await runWithTenant(userId, () => prisma.userSession.create({
    data: {
      user_id: userId,
      session_token: hashSessionToken(rawToken),
      identity_id: identityId ?? null,
      expires_at: expiresAt,
    },
  }));
  return { rawToken, expiresAt };
}

export function setSessionCookie(
  response: NextResponse,
  rawToken: string,
  expiresAt: Date,
) {
  response.cookies.set({
    name: SESSION_COOKIE,
    value: rawToken,
    httpOnly: true,
    sameSite: 'strict',
    secure: false,
    path: '/',
    expires: expiresAt,
  });
}

/**
 * Resolve the explicitly selected tenant session. The native Keychain
 * bootstrap authenticates the installation, not a candidate profile; it can
 * open the profile chooser but can never silently select a process-global
 * owner. Every tenant query therefore derives from this opaque, hashed session.
 */
export async function getCurrentUser(): Promise<User> {
  let rawToken: string | undefined;
  try {
    rawToken = (await cookies()).get(SESSION_COOKIE)?.value;
  } catch {
    throw new AuthenticationError();
  }
  if (!rawToken) throw new AuthenticationError();

  const tokenHash = hashSessionToken(rawToken);
  const session = await runAsOperator(() => prisma.userSession.findUnique({
    where: { session_token: tokenHash },
    include: { user: true },
  }));
  if (!session || session.expires_at.getTime() <= Date.now()) {
    if (session) {
      await runAsOperator(() => prisma.userSession.delete({ where: { id: session.id } })).catch(() => {});
    }
    throw new AuthenticationError();
  }
  await runWithTenant(session.user_id, () => prisma.userSession.update({
    where: { id: session.id },
    data: { last_active_at: new Date() },
  })).catch(() => {});
  setTenant(session.user_id);
  return session.user;
}

/** Like getCurrentUser but returns null instead of throwing — for soft checks. */
export async function getCurrentUserOrNull(): Promise<User | null> {
  try {
    return await getCurrentUser();
  } catch {
    return null;
  }
}
