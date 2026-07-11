import type { User } from '@prisma/client';
import { prisma } from './db';
import { createClient } from './supabase/server';
import { setTenant } from './tenant';
import { LOCAL_MODE, LOCAL_USER_EMAIL, LOCAL_USER_NAME } from './local-mode';

/**
 * Auth seam. Backed by Supabase Auth (Google). Resolves the signed-in Supabase
 * user, then maps to the app's own User row by email (created on first login).
 * Signature is unchanged so all callers keep working; throws UNAUTHENTICATED
 * when there is no session — the real per-request authorization check.
 */
export async function getCurrentUser(): Promise<User> {
  if (LOCAL_MODE) {
    const appUser = await prisma.user.upsert({
      where: { email: LOCAL_USER_EMAIL },
      update: { name: LOCAL_USER_NAME },
      create: { email: LOCAL_USER_EMAIL, name: LOCAL_USER_NAME },
    });
    setTenant(appUser.id);
    return appUser;
  }

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user?.email) throw new Error('UNAUTHENTICATED');

  const signedInEmail = user.email.toLowerCase();
  const name = (user.user_metadata?.full_name as string | undefined) ?? signedInEmail;
  const image = (user.user_metadata?.avatar_url as string | undefined) ?? null;
  const appUser = await prisma.user.upsert({
    where: { email: signedInEmail },
    update: { image },
    create: { email: signedInEmail, name, image },
  });
  // Establish tenant context for the rest of this request so every tenant-model
  // query is auto-scoped to this user (see lib/db.ts + lib/tenant.ts).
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
