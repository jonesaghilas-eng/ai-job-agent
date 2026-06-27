import type { User } from '@prisma/client';
import { prisma } from './db';
import { createClient } from './supabase/server';

/**
 * Auth seam. Backed by Supabase Auth (Google). Resolves the signed-in Supabase
 * user, then maps to the app's own User row by email (created on first login).
 * Signature is unchanged so all callers keep working; throws UNAUTHENTICATED
 * when there is no session — the real per-request authorization check.
 */
export async function getCurrentUser(): Promise<User> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user?.email) throw new Error('UNAUTHENTICATED');

  const name = (user.user_metadata?.full_name as string | undefined) ?? user.email;
  const image = (user.user_metadata?.avatar_url as string | undefined) ?? null;
  return prisma.user.upsert({
    where: { email: user.email },
    update: { image },
    create: { email: user.email, name, image },
  });
}

/** Like getCurrentUser but returns null instead of throwing — for soft checks. */
export async function getCurrentUserOrNull(): Promise<User | null> {
  try {
    return await getCurrentUser();
  } catch {
    return null;
  }
}
