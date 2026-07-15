import type { User } from '@prisma/client';
import { cookies, headers } from 'next/headers';
import { prisma } from './db';
import { findActiveDeviceSession, touchActiveDeviceSession } from './device-auth';
import { DEVICE_COOKIE, verifyDeviceSession } from './device-session';
import { LOCAL_USER_EMAIL, LOCAL_USER_NAME } from './local-mode';
import { hasValidDesktopBootstrap, workerBearerStatus } from './request-security';
import { setTenant } from './tenant';

export class AuthenticationError extends Error {
  readonly code = 'UNAUTHENTICATED';
  readonly status = 401;

  constructor() {
    super('UNAUTHENTICATED');
    this.name = 'AuthenticationError';
  }
}

async function configuredDesktopOwner(): Promise<User> {
  const email = LOCAL_USER_EMAIL();
  const name = LOCAL_USER_NAME();
  return prisma.user.upsert({
    where: { email },
    update: { name },
    create: { email, name },
  });
}

async function pairedDeviceUser(cookieValue: string | undefined): Promise<User | null> {
  const session = verifyDeviceSession(cookieValue);
  if (!session) return null;
  const active = await findActiveDeviceSession(session);
  if (!active) return null;
  const user = await prisma.user.findUnique({ where: { id: active.userId } });
  if (!user) return null;
  await touchActiveDeviceSession(active);
  return user;
}

/**
 * Resolve the authenticated local tenant. Loopback is deliberately not an
 * identity. The only accepted channels are the native Keychain bootstrap, an
 * active database-backed v2 device session, or the worker bearer channel.
 */
export async function getCurrentUser(): Promise<User> {
  let requestHeaders: Awaited<ReturnType<typeof headers>>;
  let cookieStore: Awaited<ReturnType<typeof cookies>>;
  try {
    [requestHeaders, cookieStore] = await Promise.all([headers(), cookies()]);
  } catch {
    throw new AuthenticationError();
  }

  let user: User | null = null;
  if (hasValidDesktopBootstrap(requestHeaders) || workerBearerStatus(requestHeaders) === 'VALID') {
    user = await configuredDesktopOwner();
  } else {
    user = await pairedDeviceUser(cookieStore.get(DEVICE_COOKIE)?.value);
  }

  if (!user) throw new AuthenticationError();
  setTenant(user.id);
  return user;
}

/** Like getCurrentUser but returns null instead of throwing — for soft checks. */
export async function getCurrentUserOrNull(): Promise<User | null> {
  try {
    return await getCurrentUser();
  } catch {
    return null;
  }
}

