import * as React from 'react';
import { cn } from '@/lib/utils';

/** Editorial page heading: optional eyebrow, serif title, description, actions. */
export function PageHeader({
  eyebrow,
  title,
  description,
  actions,
  className,
}: {
  eyebrow?: string;
  title: string;
  description?: string;
  actions?: React.ReactNode;
  className?: string;
}) {
  return (
    <header className={cn('mb-10 flex flex-wrap items-end justify-between gap-5', className)}>
      <div className="min-w-0">
        {eyebrow && (
          <p className="mb-2.5 text-[11px] font-medium uppercase tracking-[0.18em] text-brand">{eyebrow}</p>
        )}
        <h1 className="font-display text-4xl leading-[1.05] sm:text-5xl">{title}</h1>
        {description && (
          <p className="mt-3 max-w-2xl text-[15px] leading-relaxed text-muted-foreground">{description}</p>
        )}
      </div>
      {actions && <div className="flex shrink-0 items-center gap-3">{actions}</div>}
    </header>
  );
}
