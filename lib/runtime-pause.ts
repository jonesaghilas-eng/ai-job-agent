import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function globalPauseMarker(): string {
  return path.join(process.env.NEXUS_STATE_DIR ?? path.join(os.homedir(), '.nexus-data'), 'paused');
}

export function isGlobalPauseActive(): boolean {
  return fs.existsSync(globalPauseMarker());
}
