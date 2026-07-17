'use client';

import { useEffect, useState } from 'react';

interface SessionUser {
  name?: string | null;
  email?: string | null;
}

/** Sidebar footer: shows the local desktop user. */
export function UserMenu() {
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
    <div data-slot="user-menu" className="mt-auto flex items-center gap-2 px-2 pt-4">
      <span className="grid size-7 shrink-0 place-items-center rounded-full bg-accent text-xs font-medium">
        {label.slice(0, 1).toUpperCase()}
      </span>
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium">{label}</p>
        {currentUser.email && currentUser.name && <p className="truncate text-xs text-muted-foreground">{currentUser.email}</p>}
      </div>
    </div>
  );
}
