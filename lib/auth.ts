import type { User } from '@prisma/client';
import { prisma } from './db';
import { setOperator, setTenant } from './tenant';
import { LOCAL_USER_EMAIL, LOCAL_USER_NAME } from './local-mode';

/**
 * Auth resolver. The desktop app is single-user: the local user is resolved
 * from LOCAL_USER_EMAIL (env) and upserted into the User table. There is no
 * cloud auth provider — the user is always authenticated locally.
 */
export async function getCurrentUser(): Promise<User> {
  // User is the root tenant record; the upsert itself must run unscoped so the
  // tenant-isolation middleware doesn't reject it before the tenant is known.
  setOperator();
  const email = LOCAL_USER_EMAIL();
  const name = LOCAL_USER_NAME();
  const appUser = await prisma.user.upsert({
    where: { email },
    update: { name },
    create: { email, name },
  });
  setTenant(appUser.id);
  return appUser;
}

/** Like getCurrentUser but returns null instead of throwing — for soft checks. */
export async function getCurrentUserOrNull(): Promise<User | null> {
  try {
    return await getCurrentUser();
  } catch {
    return null;
  }
}
