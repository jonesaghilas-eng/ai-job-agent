'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { cn } from '@/lib/utils';
import { NAV_ITEMS, isActive } from './nav';
import { UserMenu } from './user-menu';
import { NexusMark } from './nexus-mark';

function NavLink({ href, label, icon: Icon, pathname }: typeof NAV_ITEMS[number] & { pathname: string }) {
  const active = isActive(pathname, href);
  return (
    <Link
      href={href}
      aria-current={active ? 'page' : undefined}
      data-slot="sidebar-link"
      data-active={active}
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
  const workspace = NAV_ITEMS.filter((i) => i.group === 'workspace');
  const activity = NAV_ITEMS.filter((i) => i.group === 'activity');
  const account = NAV_ITEMS.filter((i) => i.group === 'account');

  return (
    <aside data-slot="app-sidebar" className="hidden h-screen w-[236px] shrink-0 flex-col border-r border-sidebar-border bg-sidebar px-3 py-4 md:flex">
      <Link href="/" data-slot="sidebar-brand" className="mb-7 rounded-lg px-2 py-1.5 focus-visible:ring-2 focus-visible:ring-ring">
        <NexusMark />
      </Link>

      <nav data-slot="sidebar-nav" className="flex flex-1 flex-col gap-1" aria-label="Huvudnavigering">
        <p data-slot="nav-label" className="mb-1 px-3 text-[10px] font-semibold uppercase tracking-[0.14em] text-muted-foreground/70">Arbetsyta</p>
        {workspace.map((item) => (
          <NavLink key={item.href} {...item} pathname={pathname} />
        ))}

        <p data-slot="nav-label" className="mb-1 mt-6 px-3 text-[10px] font-semibold uppercase tracking-[0.14em] text-muted-foreground/70">Uppföljning</p>
        {activity.map((item) => (
          <NavLink key={item.href} {...item} pathname={pathname} />
        ))}

        <p data-slot="nav-label" className="mb-1 mt-6 px-3 text-[10px] font-semibold uppercase tracking-[0.14em] text-muted-foreground/70">Konto</p>
        {account.map((item) => (
          <NavLink key={item.href} {...item} pathname={pathname} />
        ))}
      </nav>

      <UserMenu />
    </aside>
  );
}
