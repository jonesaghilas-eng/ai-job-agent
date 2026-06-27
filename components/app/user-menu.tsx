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

  useEffect(() => {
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
  }, []);

  if (!user) return null;

  const label = user.name || user.email || 'Inloggad';

  async function signOut() {
    const supabase = createClient();
    await supabase.auth.signOut();
    router.push('/signin');
    router.refresh();
  }

  return (
    <div className="mt-auto flex items-center gap-2 px-2 pt-4">
      {user.image ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={user.image} alt="" className="size-7 shrink-0 rounded-full" />
      ) : (
        <span className="grid size-7 shrink-0 place-items-center rounded-full bg-accent text-xs font-medium">
          {label.slice(0, 1).toUpperCase()}
        </span>
      )}
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium">{label}</p>
        {user.email && user.name && <p className="truncate text-xs text-muted-foreground">{user.email}</p>}
      </div>
      <button
        type="button"
        onClick={() => void signOut()}
        className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        aria-label="Logga ut"
        title="Logga ut"
      >
        <LogOut className="size-4" />
      </button>
    </div>
  );
}
