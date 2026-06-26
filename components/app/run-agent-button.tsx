'use client';

import Link from 'next/link';
import { Play } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

/**
 * Sends the user to the transparent session screen instead of firing a run
 * blindly — so "Run agent" always shows what it will do and live progress.
 */
export function RunAgentButton({
  size = 'default',
  className,
}: {
  size?: 'sm' | 'default' | 'lg';
  className?: string;
}) {
  return (
    <Button size={size} className={cn('gap-2', className)} render={<Link href="/session" />}>
      <Play aria-hidden="true" />
      Run agent
    </Button>
  );
}
