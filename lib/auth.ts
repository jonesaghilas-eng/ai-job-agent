import type { User } from '@prisma/client';
import { headers } from 'next/headers';
import { prisma } from './db';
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

/**
 * Resolve the authenticated local tenant. Loopback is deliberately not an
 * identity. Single-user v1 accepts only the native Keychain bootstrap or the
 * independent worker bearer channel. Remote/device sessions remain disabled.
 */
export async function getCurrentUser(): Promise<User> {
  let requestHeaders: Awaited<ReturnType<typeof headers>>;
  try {
    requestHeaders = await headers();
  } catch {
    throw new AuthenticationError();
  }

  let user: User | null = null;
  if (hasValidDesktopBootstrap(requestHeaders) || workerBearerStatus(requestHeaders) === 'VALID') {
    user = await configuredDesktopOwner();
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
