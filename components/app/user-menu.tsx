'use client';

import { useEffect, useState } from 'react';
import { signOut } from 'next-auth/react';
import { LogOut } from 'lucide-react';

interface SessionUser {
  name?: string | null;
  email?: string | null;
  image?: string | null;
}

/** Sidebar footer: the signed-in Google user + a sign-out action. */
export function UserMenu() {
  const [user, setUser] = useState<SessionUser | null>(null);

  useEffect(() => {
    fetch('/api/auth/session')
      .then((r) => (r.ok ? r.json() : null))
      .then((s) => s?.user && setUser(s.user))
      .catch(() => {});
  }, []);

  if (!user) return null;

  const label = user.name || user.email || 'Inloggad';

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
        onClick={() => signOut({ callbackUrl: '/signin' })}
        className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        aria-label="Logga ut"
        title="Logga ut"
      >
        <LogOut className="size-4" />
      </button>
    </div>
  );
}
