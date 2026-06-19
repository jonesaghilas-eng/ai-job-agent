import * as React from 'react';
import type { LucideIcon } from 'lucide-react';
import { cn } from '@/lib/utils';

type Tone = 'neutral' | 'info' | 'success' | 'danger';

const iconTones: Record<Tone, string> = {
  neutral: 'bg-surface-3 text-muted',
  info: 'bg-primary/15 text-primary',
  success: 'bg-accent/15 text-accent',
  danger: 'bg-danger/15 text-danger',
};

export function Stat({
  label,
  value,
  icon: Icon,
  tone = 'neutral',
  loading,
}: {
  label: string;
  value: React.ReactNode;
  icon: LucideIcon;
  tone?: Tone;
  loading?: boolean;
}) {
  return (
    <div className="surface flex items-center gap-4 p-4">
      <span className={cn('flex h-10 w-10 shrink-0 items-center justify-center rounded-lg', iconTones[tone])}>
        <Icon className="h-5 w-5" aria-hidden="true" />
      </span>
      <div className="min-w-0">
        <div className="text-2xl font-semibold leading-none tabular-nums">{loading ? '—' : value}</div>
        <div className="mt-1.5 truncate text-xs font-medium uppercase tracking-wide text-faint">{label}</div>
      </div>
    </div>
  );
}
