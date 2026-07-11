'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import { Menu, Search } from 'lucide-react';
import { Sidebar } from './sidebar';
import { CommandPalette } from './command-palette';
import { NAV_ITEMS, isActive } from './nav';
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetTrigger } from '@/components/ui/sheet';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { NexusMark } from './nexus-mark';
import { RuntimeStatus } from './runtime-status';

function openCommand() {
  window.dispatchEvent(new Event('nexus:command'));
}

export function AppShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const reduceMotion = useReducedMotion();
  const currentPage = NAV_ITEMS.find((item) => isActive(pathname, item.href));

  // Sign-in is fully chrome-less (no nav at all).
  if (pathname.startsWith('/signin')) {
    return <div className="min-h-screen bg-gradient-to-b from-accent/30 via-background to-background">{children}</div>;
  }

  // Onboarding is a focused, full-screen flow — no sidebar/app chrome, so it
  // reads as the dedicated first experience.
  if (pathname.startsWith('/onboarding')) {
    return (
      <div className="min-h-screen bg-gradient-to-b from-accent/30 via-background to-background">
        <header className="flex h-14 items-center px-6">
          <Link href="/"><NexusMark /></Link>
        </header>
        <main className="px-4 pb-20 pt-2">{children}</main>
      </div>
    );
  }

  return (
    <div className="flex min-h-screen">
      <Sidebar />

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-30 flex h-14 items-center gap-3 border-b border-border bg-background/92 px-4 backdrop-blur md:px-5">
          {/* Mobile menu */}
          <Sheet>
            <SheetTrigger
              render={
                <Button variant="ghost" size="icon" className="md:hidden" aria-label="Open menu" />
              }
            >
              <Menu aria-hidden="true" />
            </SheetTrigger>
            <SheetContent side="left" className="w-72 p-0">
              <SheetHeader className="border-b border-border px-5 py-4">
                <SheetTitle><NexusMark /></SheetTitle>
              </SheetHeader>
              <nav className="flex flex-col gap-1 p-3" aria-label="Primary">
                {NAV_ITEMS.map(({ href, label, icon: Icon }) => (
                  <Link
                    key={href}
                    href={href}
                    aria-current={isActive(pathname, href) ? 'page' : undefined}
                    className={cn(
                      'flex items-center gap-3 rounded-md px-3 py-2.5 text-sm transition-colors',
                      isActive(pathname, href)
                        ? 'bg-accent font-medium text-foreground'
                        : 'text-muted-foreground hover:bg-accent/60 hover:text-foreground',
                    )}
                  >
                    <Icon className="size-4" aria-hidden="true" />
                    {label}
                  </Link>
                ))}
              </nav>
            </SheetContent>
          </Sheet>

          <span className="hidden min-w-28 text-sm font-semibold text-foreground md:block">{currentPage?.label ?? 'Nexus'}</span>

          {/* Command palette trigger */}
          <button
            type="button"
            onClick={openCommand}
            className="flex h-9 w-full max-w-sm cursor-pointer items-center gap-2 rounded-md border border-border bg-card px-3 text-sm text-muted-foreground shadow-sm transition-colors hover:border-foreground/20 hover:bg-accent/50"
          >
            <Search className="size-4" aria-hidden="true" />
            Search…
            <kbd className="ml-auto hidden rounded border border-border bg-muted px-1.5 py-0.5 font-mono text-[10px] sm:inline-block">
              ⌘K
            </kbd>
          </button>
          <div className="ml-auto"><RuntimeStatus /></div>
        </header>

        <main className="min-w-0 flex-1">
          {reduceMotion ? (
            children
          ) : (
            <AnimatePresence mode="wait">
              <motion.div
                key={pathname}
                initial={{ opacity: 0, y: 6 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0 }}
                transition={{ duration: 0.3, ease: [0.16, 1, 0.3, 1] }}
              >
                {children}
              </motion.div>
            </AnimatePresence>
          )}
        </main>
      </div>

      <CommandPalette />
    </div>
  );
}
