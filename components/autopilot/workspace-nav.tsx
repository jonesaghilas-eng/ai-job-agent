'use client';

/**
 * Nexus beta: Autopilot workspace navigation
 *
 * Tabs: Fetch | Apply
 * Shows session status and pause indicator.
 */
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { Search, Send, Pause, Play, Square } from 'lucide-react';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';

interface WorkspaceNavProps {
  sessionStatus?: 'CREATED' | 'RUNNING' | 'PAUSED' | 'COMPLETED' | 'CANCELLED' | null;
  sessionMode?: 'FETCH' | 'APPLY' | null;
  sessionDuration?: number;
  onPause?: () => void;
  onResume?: () => void;
  onStop?: () => void;
  disabled?: boolean;
}

export function WorkspaceNav({
  sessionStatus,
  sessionMode,
  sessionDuration,
  onPause,
  onResume,
  onStop,
  disabled,
}: WorkspaceNavProps) {
  const pathname = usePathname();
  const isFetch = pathname.startsWith('/autopilot/fetch');
  const isApply = pathname.startsWith('/autopilot/apply');

  const isRunning = sessionStatus === 'RUNNING';
  const isPaused = sessionStatus === 'PAUSED';

  return (
    <div className="flex items-center gap-4 border-b px-6 py-2">
      {/* Tabs */}
      <div className="flex items-center gap-1" role="tablist">
        <Link
          href="/autopilot/fetch"
          role="tab"
          aria-selected={isFetch}
          className={cn(
            'inline-flex items-center gap-2 rounded-md px-4 py-2 text-sm font-medium transition-colors',
            isFetch
              ? 'bg-accent text-foreground'
              : 'text-muted-foreground hover:text-foreground hover:bg-accent/50',
          )}
        >
          <Search className="size-4" />
          Hitta jobb
        </Link>
        <Link
          href="/autopilot/apply"
          role="tab"
          aria-selected={isApply}
          className={cn(
            'inline-flex items-center gap-2 rounded-md px-4 py-2 text-sm font-medium transition-colors',
            isApply
              ? 'bg-accent text-foreground'
              : 'text-muted-foreground hover:text-foreground hover:bg-accent/50',
          )}
        >
          <Send className="size-4" />
          Ansök
        </Link>
      </div>

      {/* Session controls */}
      {sessionStatus && (
        <div className="ml-auto flex items-center gap-2">
          {/* Status indicator */}
          <span className={cn(
            'inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium',
            isRunning && 'bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400',
            isPaused && 'bg-yellow-100 text-yellow-700 dark:bg-yellow-900/30 dark:text-yellow-400',
            sessionStatus === 'COMPLETED' && 'bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-400',
          )}>
            <span className={cn(
              'size-1.5 rounded-full',
              isRunning && 'bg-green-500 animate-pulse',
              isPaused && 'bg-yellow-500',
              sessionStatus === 'COMPLETED' && 'bg-blue-500',
            )} />
            {sessionStatus === 'RUNNING' && `Kör ${sessionMode?.toLowerCase() ?? ''} (${sessionDuration ?? 0} min)`}
            {sessionStatus === 'PAUSED' && 'Pausad'}
            {sessionStatus === 'COMPLETED' && 'Klar'}
            {sessionStatus === 'CANCELLED' && 'Avbruten'}
            {sessionStatus === 'CREATED' && 'Redo'}
          </span>

          {/* Controls */}
          {isRunning && onPause && (
            <Button variant="outline" size="sm" onClick={onPause} disabled={disabled}>
              <Pause className="size-3.5 mr-1" />
              Pausa
            </Button>
          )}
          {isPaused && onResume && (
            <Button variant="outline" size="sm" onClick={onResume} disabled={disabled}>
              <Play className="size-3.5 mr-1" />
              Återuppta
            </Button>
          )}
          {(isRunning || isPaused) && onStop && (
            <Button variant="outline" size="sm" onClick={onStop} disabled={disabled}>
              <Square className="size-3.5 mr-1" />
              Stoppa
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
