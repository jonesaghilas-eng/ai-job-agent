import { prisma } from '@/lib/db';
import type { Prisma } from '@prisma/client';

export const HEARTBEAT_FRESH_MS = 45_000;

export type HeartbeatInput = {
  service: string;
  instanceId: string;
  status: 'STARTING' | 'HEALTHY' | 'DEGRADED' | 'STOPPED';
  buildSha?: string;
  configHash?: string;
  activeLeaseId?: string | null;
  success?: boolean;
  error?: string | null;
  details?: Record<string, unknown>;
};

export async function upsertHeartbeat(userId: string, input: HeartbeatInput) {
  const now = new Date();
  const data = {
    status: input.status,
    build_sha: input.buildSha,
    config_hash: input.configHash,
    active_lease_id: input.activeLeaseId,
    last_tick_at: now,
    ...(input.success ? { last_success_at: now } : {}),
    last_error: input.error,
    details: input.details as Prisma.InputJsonValue | undefined,
  };
  return prisma.serviceHeartbeat.upsert({
    where: {
      user_id_service_instance_id: {
        user_id: userId,
        service: input.service,
        instance_id: input.instanceId,
      },
    },
    update: data,
    create: {
      user_id: userId,
      service: input.service,
      instance_id: input.instanceId,
      ...data,
    },
  });
}

export function heartbeatState(lastTickAt: Date, status: string, now = Date.now()) {
  const ageMs = Math.max(0, now - lastTickAt.getTime());
  return {
    fresh: ageMs <= HEARTBEAT_FRESH_MS,
    ageMs,
    effectiveStatus: ageMs <= HEARTBEAT_FRESH_MS ? status : 'STOPPED',
  };
}
