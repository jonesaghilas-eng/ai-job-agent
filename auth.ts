import NextAuth from 'next-auth';
import Google from 'next-auth/providers/google';
import { PrismaAdapter } from '@auth/prisma-adapter';
import { prisma } from '@/lib/db';

/**
 * Auth.js (NextAuth v5) — Google sign-in, self-hosted with the Prisma adapter so
 * all identity data lives in our own Supabase. Reads AUTH_GOOGLE_ID /
 * AUTH_GOOGLE_SECRET / AUTH_SECRET from the environment.
 *
 * Database session strategy: the session is a row in Session, and the session
 * callback exposes the DB user id so server code (getCurrentUser) can scope by it.
 */
export const { handlers, auth, signIn, signOut } = NextAuth({
  adapter: PrismaAdapter(prisma),
  providers: [Google],
  session: { strategy: 'database' },
  pages: { signIn: '/signin' },
  callbacks: {
    session({ session, user }) {
      if (session.user) session.user.id = user.id;
      return session;
    },
  },
});
