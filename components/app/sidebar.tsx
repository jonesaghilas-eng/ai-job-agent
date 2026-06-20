'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { cn } from '@/lib/utils';
import { NAV_ITEMS, isActive } from './nav';

function NavLink({ href, label, icon: Icon, pathname }: typeof NAV_ITEMS[number] & { pathname: string }) {
  const active = isActive(pathname, href);
  return (
    <Link
      href={href}
      aria-current={active ? 'page' : undefined}
      className={cn(
        'flex items-center gap-3 rounded-md px-3 py-2 text-sm transition-colors duration-200',
        active
          ? 'bg-accent font-medium text-foreground'
          : 'text-muted-foreground hover:bg-accent/60 hover:text-foreground',
      )}
    >
      <Icon className="size-4" aria-hidden="true" />
      {label}
    </Link>
  );
}

export function Sidebar() {
  const pathname = usePathname();
  const main = NAV_ITEMS.filter((i) => i.group === 'main');
  const account = NAV_ITEMS.filter((i) => i.group === 'account');

  return (
    <aside className="sticky top-0 hidden h-screen w-64 shrink-0 flex-col border-r border-border bg-sidebar px-3 py-5 md:flex">
      <Link href="/" className="mb-8 flex items-center gap-2.5 px-2">
        <span className="flex size-8 items-center justify-center rounded-lg bg-primary text-primary-foreground">
          <span className="font-display text-sm leading-none">N</span>
        </span>
        <span className="font-display text-lg">Nexus</span>
      </Link>

      <nav className="flex flex-1 flex-col gap-1" aria-label="Primary">
        {main.map((item) => (
          <NavLink key={item.href} {...item} pathname={pathname} />
        ))}

        <p className="mt-6 mb-1 px-3 text-[11px] font-medium uppercase tracking-[0.14em] text-muted-foreground/70">
          Account
        </p>
        {account.map((item) => (
          <NavLink key={item.href} {...item} pathname={pathname} />
        ))}
      </nav>

      <div className="mt-auto flex items-center gap-2 px-3 pt-4 text-xs text-muted-foreground">
        <span className="size-1.5 rounded-full bg-brand" aria-hidden="true" />
        Autonomous job agent
      </div>
    </aside>
  );
}
