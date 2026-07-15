import * as React from 'react';
import { cn } from '@/lib/utils';

/** Circular match-score gauge (SVG stroke ring). */
export function ScoreRing({
  value,
  size = 40,
  strokeWidth = 5,
  className,
}: {
  value: number;
  size?: number;
  strokeWidth?: number;
  className?: string;
}) {
  const pct = Math.round(value * 100);
  const radius = (size - strokeWidth) / 2;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference - (pct / 100) * circumference;

  const color =
    value >= 0.75 ? 'text-emerald-500' : value >= 0.5 ? 'text-amber-500' : 'text-rose-500';

  return (
    <div
      className={cn('relative grid shrink-0 place-items-center', className)}
      style={{ width: size, height: size }}
      role="img"
      aria-label={`Match score ${pct} percent`}
    >
      <svg
        width={size}
        height={size}
        viewBox={`0 0 ${size} ${size}`}
        className="absolute inset-0 -rotate-90"
        fill="none"
      >
        <circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          stroke="currentColor"
          strokeWidth={strokeWidth}
          className="text-muted/60"
        />
        <circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          stroke="currentColor"
          strokeWidth={strokeWidth}
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={dashOffset}
          className={cn('transition-all duration-500 ease-out', color)}
        />
      </svg>
      <span className={cn('relative text-[10px] font-semibold tabular-nums', color)}>
        {pct}
      </span>
    </div>
  );
}
