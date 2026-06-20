import * as React from 'react';

/** Circular match-score gauge (conic-gradient ring) for the cockpit cards. */
export function ScoreRing({ value, size = 44 }: { value: number; size?: number }) {
  const pct = Math.round(value * 100);
  const color =
    value >= 0.75 ? 'var(--color-accent)' : value >= 0.5 ? 'var(--color-primary)' : 'var(--color-faint)';
  const inner = size - 8;

  return (
    <div
      className="grid shrink-0 place-items-center rounded-full"
      style={{ width: size, height: size, background: `conic-gradient(${color} ${pct * 3.6}deg, var(--color-surface-3) 0deg)` }}
      role="img"
      aria-label={`Match score ${pct} percent`}
    >
      <div className="grid place-items-center rounded-full bg-surface" style={{ width: inner, height: inner }}>
        <span className="text-[11px] font-semibold tabular-nums" style={{ color }}>{pct}</span>
      </div>
    </div>
  );
}
