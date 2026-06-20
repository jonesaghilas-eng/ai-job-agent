'use client';

import { Play, Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useRunAgent } from '@/lib/use-run-agent';
import { cn } from '@/lib/utils';

export function RunAgentButton({
  size = 'default',
  className,
}: {
  size?: 'sm' | 'default' | 'lg';
  className?: string;
}) {
  const { run, running } = useRunAgent();
  return (
    <Button onClick={run} disabled={running} size={size} className={cn('gap-2', className)}>
      {running ? <Loader2 className="animate-spin" aria-hidden="true" /> : <Play aria-hidden="true" />}
      {running ? 'Running' : 'Run agent'}
    </Button>
  );
}
