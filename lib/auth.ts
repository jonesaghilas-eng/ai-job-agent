import type { User } from '@prisma/client';
import { prisma } from './db';

/**
 * Auth seam. Real authentication (Supabase Auth + RLS) is intentionally deferred;
 * for now the app is single-user. Every server route/page resolves "the current
 * user" through here, so swapping in real auth later is a one-file change.
 */
export async function getCurrentUser(): Promise<User> {
  const existing = await prisma.user.findFirst({ orderBy: { created_at: 'asc' } });
  if (existing) return existing;

  return prisma.user.create({
    data: {
      name: 'You',
      cv_text: '',
      preferences_json: JSON.stringify({ query: 'utvecklare', min_score: 0.75, locations: [] }),
    },
  });
}
