'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { LogOut } from 'lucide-react';
import { createClient } from '@/lib/supabase/client';

interface SessionUser {
  name?: string | null;
  email?: string | null;
  image?: string | null;
}

/** Sidebar footer: the signed-in Google user + a sign-out action (Supabase). */
export function UserMenu() {
  const router = useRouter();
  const [user, setUser] = useState<SessionUser | null>(null);
  // The native desktop shell serves the same UI through `nexus://`. Checking
  // the runtime protocol makes it safe even if a stale normal bundle exists:
  // it must never try to initialize Supabase inside the local app.
  const localMode = process.env.NEXT_PUBLIC_NEXUS_LOCAL_MODE === 'true'
    || (typeof window !== 'undefined' && window.location.protocol === 'nexus:');
  const localUser: SessionUser | null = localMode
    ? {
      name: process.env.NEXT_PUBLIC_NEXUS_LOCAL_USER_NAME || 'Jones Dabbab',
      email: process.env.NEXT_PUBLIC_NEXUS_LOCAL_USER_EMAIL || 'jonesaghilas@gmail.com',
      }
    : null;

  useEffect(() => {
    if (localMode) return;
    const supabase = createClient();
    supabase.auth.getUser().then(({ data }) => {
      const u = data.user;
      if (u) {
        setUser({
          name: (u.user_metadata?.full_name as string) ?? null,
          email: u.email ?? null,
          image: (u.user_metadata?.avatar_url as string) ?? null,
        });
      }
    });
  }, [localMode]);

  const currentUser = localUser ?? user;
  if (!currentUser) return null;

  const label = currentUser.name || currentUser.email || 'Inloggad';

  async function signOut() {
    if (localMode) return;
    const supabase = createClient();
    await supabase.auth.signOut();
    router.push('/signin');
    router.refresh();
  }

  return (
    <div className="mt-auto flex items-center gap-2 px-2 pt-4">
      {currentUser.image ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={currentUser.image} alt="" className="size-7 shrink-0 rounded-full" />
      ) : (
        <span className="grid size-7 shrink-0 place-items-center rounded-full bg-accent text-xs font-medium">
          {label.slice(0, 1).toUpperCase()}
        </span>
      )}
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium">{label}</p>
        {currentUser.email && currentUser.name && <p className="truncate text-xs text-muted-foreground">{currentUser.email}</p>}
      </div>
      {!localMode && (
        <button
          type="button"
          onClick={() => void signOut()}
          className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          aria-label="Logga ut"
          title="Logga ut"
        >
          <LogOut className="size-4" />
        </button>
      )}
    </div>
  );
}
