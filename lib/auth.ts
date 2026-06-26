import type { User } from '@prisma/client';
import { prisma } from './db';
import { auth } from '@/auth';

/**
 * Auth seam. Every server route/page resolves "the current user" through here.
 * Backed by Auth.js (Google) — the session's DB user. Signature is unchanged so
 * all callers keep working; it throws UNAUTHENTICATED when there is no session,
 * which is the real per-request authorization check (the proxy gate is only a
 * cheap UX redirect).
 */
export async function getCurrentUser(): Promise<User> {
  const session = await auth();
  if (!session?.user?.id) throw new Error('UNAUTHENTICATED');
  return prisma.user.findUniqueOrThrow({ where: { id: session.user.id } });
}

/** Like getCurrentUser but returns null instead of throwing — for soft checks. */
export async function getCurrentUserOrNull(): Promise<User | null> {
  const session = await auth();
  if (!session?.user?.id) return null;
  return prisma.user.findUnique({ where: { id: session.user.id } });
}
