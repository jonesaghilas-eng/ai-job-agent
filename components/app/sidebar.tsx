'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { Bot } from 'lucide-react';
import { cn } from '@/lib/utils';
import { NAV_ITEMS, isActive } from './nav';

export function Sidebar() {
  const pathname = usePathname();

  return (
    <aside className="sticky top-0 hidden h-screen w-64 shrink-0 flex-col border-r border-border bg-surface/40 px-4 py-5 md:flex">
      <Link href="/" className="mb-8 flex items-center gap-2.5 px-2">
        <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-primary/15 ring-1 ring-inset ring-primary/25">
          <Bot className="h-5 w-5 text-primary" aria-hidden="true" />
        </span>
        <span className="text-[15px] font-semibold tracking-tight">Nexus</span>
      </Link>

      <p className="mb-2 px-3 text-[11px] font-semibold uppercase tracking-wider text-faint">Menu</p>
      <nav className="flex flex-col gap-1" aria-label="Primary">
        {NAV_ITEMS.map(({ href, label, icon: Icon }) => {
          const active = isActive(pathname, href);
          return (
            <Link
              key={href}
              href={href}
              aria-current={active ? 'page' : undefined}
              className={cn(
                'group relative flex items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium transition-colors duration-200',
                active
                  ? 'bg-surface-2 text-foreground'
                  : 'text-muted hover:bg-surface-2/60 hover:text-foreground',
              )}
            >
              <span
                className={cn(
                  'absolute left-0 top-1/2 h-5 w-0.5 -translate-y-1/2 rounded-full bg-primary transition-opacity',
                  active ? 'opacity-100' : 'opacity-0',
                )}
                aria-hidden="true"
              />
              <Icon className="h-4 w-4" aria-hidden="true" />
              {label}
            </Link>
          );
        })}
      </nav>

      <div className="mt-auto flex items-center gap-2 px-3 pt-4 text-xs text-faint">
        <span className="h-1.5 w-1.5 rounded-full bg-accent" aria-hidden="true" />
        Autonomous job agent
      </div>
    </aside>
  );
}
