import { api } from './api-client.js';

const INSTANCE_ID = process.env.NEXUS_WORKER_INSTANCE_ID || `worker-${process.pid}`;
const BUILD_SHA = process.env.NEXUS_BUILD_SHA || 'local';
const CONFIG_HASH = process.env.NEXUS_CONFIG_HASH || '';
const RELEASE_ID = process.env.NEXUS_RELEASE_ID || 'unversioned';
const SCHEMA_VERSION = process.env.NEXUS_SCHEMA_VERSION || 'unversioned';
const SCHEMA_HASH = process.env.NEXUS_SCHEMA_HASH || 'UNLOCKED';
const DEPENDENCY_HASH = process.env.NEXUS_DEPENDENCY_HASH || 'UNLOCKED';
let timer: ReturnType<typeof setInterval> | null = null;
let lastDetails: Record<string, unknown> = {};

export async function heartbeat(input?: {
  status?: 'STARTING' | 'HEALTHY' | 'DEGRADED' | 'STOPPED';
  success?: boolean;
  error?: string | null;
  activeLeaseId?: string | null;
  details?: Record<string, unknown>;
}) {
  const details = {
    releaseId: RELEASE_ID,
    schemaVersion: SCHEMA_VERSION,
    schemaHash: SCHEMA_HASH,
    dependencyHash: DEPENDENCY_HASH,
    ...lastDetails,
    ...(input?.details ?? {}),
  };
  lastDetails = details;
  await api('/api/worker/heartbeat', {
    method: 'POST',
    timeoutMs: 10_000,
    body: JSON.stringify({
      service: 'worker',
      instanceId: INSTANCE_ID,
      status: input?.status ?? 'HEALTHY',
      buildSha: BUILD_SHA,
      configHash: CONFIG_HASH,
      success: input?.success ?? true,
      error: input?.error ?? null,
      activeLeaseId: input?.activeLeaseId ?? null,
      details,
    }),
  });
}

export function startHeartbeat() {
  if (timer) return;
  void heartbeat({ status: 'STARTING', success: false }).catch(() => {});
  timer = setInterval(() => void heartbeat().catch(() => {}), 15_000);
  timer.unref?.();
}

export async function stopHeartbeat() {
  if (timer) clearInterval(timer);
  timer = null;
  await heartbeat({ status: 'STOPPED', success: false }).catch(() => {});
}
