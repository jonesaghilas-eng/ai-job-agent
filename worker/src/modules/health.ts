import os from 'node:os';
import { api } from './api-client.js';
import { logger } from './logger.js';

const log = logger('health');

/**
 * Report the worker's current in-flight count and identity to the app.
 * The app stores this in WorkerState so the health endpoint can return it.
 */
export async function reportWorkerMetrics(
  inFlight: number,
  workerId?: string,
): Promise<void> {
  const id = workerId ?? `${os.hostname()}-${process.pid}`;
  try {
    await api('/api/worker/metrics', {
      method: 'POST',
      body: JSON.stringify({ inFlight, workerId: id }),
    });
    log.debug({
      message: 'reported worker metrics',
      metadata: { inFlight, workerId: id },
    });
  } catch (e) {
    log.error({
      message: 'failed to report worker metrics',
      error: e,
      metadata: { inFlight, workerId: id },
    });
  }
}
