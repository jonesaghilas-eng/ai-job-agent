import fs from 'node:fs';
import path from 'node:path';

export type RuntimeGate = Readonly<{
  blocked: boolean;
  mode: 'RUNNING' | 'PAUSED' | 'DRAINING';
  marker: string | null;
}>;

export function runtimeGate(
  stateDir = process.env.NEXUS_STATE_DIR || path.resolve('..', '.nexus-data'),
): RuntimeGate {
  const paused = path.join(stateDir, 'paused');
  if (fs.existsSync(paused)) return { blocked: true, mode: 'PAUSED', marker: paused };
  const draining = path.join(stateDir, 'draining');
  if (fs.existsSync(draining)) return { blocked: true, mode: 'DRAINING', marker: draining };
  return { blocked: false, mode: 'RUNNING', marker: null };
}

