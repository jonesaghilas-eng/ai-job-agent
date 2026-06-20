import * as React from 'react';

/** Circular match-score gauge (conic ring). */
export function ScoreRing({ value, size = 40 }: { value: number; size?: number }) {
  const pct = Math.round(value * 100);
  const color =
    value >= 0.75 ? 'var(--brand)' : value >= 0.5 ? 'var(--foreground)' : 'var(--muted-foreground)';
  const inner = size - 7;

  return (
    <div
      className="grid shrink-0 place-items-center rounded-full"
      style={{ width: size, height: size, background: `conic-gradient(${color} ${pct * 3.6}deg, var(--muted) 0deg)` }}
      role="img"
      aria-label={`Match score ${pct} percent`}
    >
      <div className="grid place-items-center rounded-full bg-card" style={{ width: inner, height: inner }}>
        <span className="text-[10px] font-semibold tabular-nums" style={{ color }}>{pct}</span>
      </div>
    </div>
  );
}
