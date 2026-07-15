import { Waypoints } from 'lucide-react';
import { cn } from '@/lib/utils';

export function NexusMark({ className, compact = false }: { className?: string; compact?: boolean }) {
  return (
    <span data-slot="nexus-mark" className={cn('inline-flex items-center gap-2.5', className)} aria-label="Nexus">
      <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-[#171a1f] text-white shadow-sm ring-1 ring-black/10">
        <Waypoints className="size-5 text-[#8bd8c7]" strokeWidth={1.8} aria-hidden="true" />
      </span>
      {!compact && (
        <span className="min-w-0 leading-none">
          <span className="block text-[17px] font-semibold text-foreground">Nexus</span>
          <span className="mt-1 block text-[10px] font-medium uppercase tracking-[0.12em] text-muted-foreground">Job autopilot</span>
        </span>
      )}
    </span>
  );
}
