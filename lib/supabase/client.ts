import { createBrowserClient } from '@supabase/ssr';

/** Supabase browser client — used by client components for sign-in / sign-out. */
export function createClient() {
  return createBrowserClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
  );
}
