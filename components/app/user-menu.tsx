'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';

interface SessionUser {
  name?: string | null;
  email?: string | null;
}

/** Sidebar footer: shows the local desktop user. */
export function UserMenu() {
  const router = useRouter();
  const [currentUser, setCurrentUser] = useState<SessionUser>({});

  useEffect(() => {
    const controller = new AbortController();
    void fetch('/api/session', {
      credentials: 'same-origin',
      signal: controller.signal,
    })
      .then(async (response) => {
        if (!response.ok) throw new Error(`Session request failed (${response.status})`);
        return response.json() as Promise<{ user?: SessionUser }>;
      })
      .then((session) => setCurrentUser(session.user ?? {}))
      .catch((error: unknown) => {
        if (!(error instanceof DOMException && error.name === 'AbortError')) {
          setCurrentUser({});
        }
      });
    return () => controller.abort();
  }, []);

  const label = currentUser.name || currentUser.email || 'Användare';

  return (
    <button type="button" onClick={async () => { await fetch('/api/v1/auth/logout', { method: 'POST' }); router.replace('/signin'); router.refresh(); }} title="Byt profil" data-slot="user-menu" className="mt-auto flex w-full items-center gap-2 rounded-lg px-2 pt-4 text-left hover:opacity-80">
      <span className="grid size-7 shrink-0 place-items-center rounded-full bg-accent text-xs font-medium">
        {label.slice(0, 1).toUpperCase()}
      </span>
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium">{label}</p>
        {currentUser.email && currentUser.name && <p className="truncate text-xs text-muted-foreground">{currentUser.email}</p>}
      </div>
    </button>
  );
}
