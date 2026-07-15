'use client';

import { cloneElement, type ReactElement } from 'react';
import { getStatusConfig } from './utils';

export function StatusPill({ status, label }: { status: string; label?: string }) {
  const cfg = getStatusConfig(status, label);
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-semibold ${cfg.pill}`}>
      {cloneElement(cfg.icon as ReactElement<{ className?: string }>, { className: 'size-3.5' })}
      {cfg.label}
    </span>
  );
}
