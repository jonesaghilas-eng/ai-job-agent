import { spawn, type ChildProcess } from 'node:child_process';
import { logger } from './logger.js';

const log = logger('power');
let inhibitor: ChildProcess | null = null;

export function setMissionAwake(active: boolean): void {
  if (process.platform !== 'darwin') return;
  if (active && !inhibitor) {
    inhibitor = spawn('/usr/bin/caffeinate', ['-i'], { stdio: 'ignore' });
    inhibitor.once('exit', () => { inhibitor = null; });
    inhibitor.once('error', (error) => {
      log.warn({ message: 'macOS wake inhibitor could not start', error });
      inhibitor = null;
    });
    log.info('Aktivt uppdrag håller Macen vaken; skärmen får släckas.');
    return;
  }
  if (!active && inhibitor) {
    inhibitor.kill('SIGTERM');
    inhibitor = null;
    log.info('Inget aktivt uppdrag; macOS normal sleep är återställd.');
  }
}

export function stopMissionAwake(): void {
  if (!inhibitor) return;
  inhibitor.kill('SIGTERM');
  inhibitor = null;
}

