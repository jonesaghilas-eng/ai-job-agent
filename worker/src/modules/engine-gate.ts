import {
  decodeCapability,
  stagehandCapabilityEnabled,
  skyvernCapabilityEnabled,
  STAGEHAND_PILOT_VERSION,
  SKYVERN_PILOT_VERSION,
  type EngineCapability,
  type CapabilityContext,
} from '../../../lib/engine-capability';
import type { QueueItem } from './types.js';
import { api } from './api-client.js';

export { STAGEHAND_PILOT_VERSION, SKYVERN_PILOT_VERSION };

const RELEASE_ID = process.env.NEXUS_RELEASE_ID ?? 'nexus-local';

export function expectedReleaseId(): string {
  return RELEASE_ID;
}

function leaseSnapshot(item: QueueItem): string | undefined {
  if (!item.browserLeaseId || !item.browserFenceToken) return undefined;
  return `${item.browserLeaseId}:${item.browserFenceToken}:${item.browserLeaseGeneration ?? 1}`;
}

function fenceSnapshot(item: QueueItem): string | undefined {
  if (!item.browserLeaseId || !item.browserFenceToken) return undefined;
  return `${item.browserLeaseId}:${item.browserFenceToken}:${item.browserLeaseGeneration ?? 1}`;
}

export function buildEngineCapabilityContext(item: QueueItem): CapabilityContext {
  return {
    userId: item.userId,
    releaseId: RELEASE_ID,
    consentVersion: item.consentVersion,
    taskId: item.applyTaskId,
    attempt: item.attemptCount,
    cancelEpoch: item.cancelEpoch,
    workerId: item.workerId ?? undefined,
    leaseSnapshot: leaseSnapshot(item),
    fenceSnapshot: fenceSnapshot(item),
  };
}

export function decodeEngineCapability(encoded: string | undefined): EngineCapability | undefined {
  if (!encoded) return undefined;
  try {
    return decodeCapability(encoded);
  } catch {
    return undefined;
  }
}

export function stagehandEngineEnabled(item: QueueItem, capability?: EngineCapability): boolean {
  const taskCap = capability ?? decodeEngineCapability(item.stagehandMotorCapability ?? item.stagehandCapability);
  if (!taskCap) return false;
  return stagehandCapabilityEnabled(taskCap, buildEngineCapabilityContext(item));
}

export function skyvernEngineEnabled(item: QueueItem, capability?: EngineCapability): boolean {
  const taskCap = capability ?? decodeEngineCapability(item.skyvernMotorCapability ?? item.skyvernCapability);
  if (!taskCap) return false;
  return skyvernCapabilityEnabled(taskCap, buildEngineCapabilityContext(item));
}

type EngineCapabilityResponse = { success: true; capability: string } | { success: false; error: string };

export async function requestEngineCapability(
  item: QueueItem,
  engine: 'stagehand' | 'skyvern',
): Promise<string | undefined> {
  if (!item.userId || !item.applyTaskId || !item.browserLeaseId || !item.browserFenceToken) return undefined;
  try {
    const response = await api<EngineCapabilityResponse>('/api/worker/engine-capability', {
      method: 'POST',
      body: JSON.stringify({
        engine,
        userId: item.userId,
        taskId: item.applyTaskId,
        attempt: item.attemptCount,
        cancelEpoch: item.cancelEpoch,
        workerId: item.workerId,
        leaseId: item.browserLeaseId,
        fenceToken: item.browserFenceToken,
        generation: item.browserLeaseGeneration,
      }),
    });
    if (!response.success) return undefined;
    return response.capability;
  } catch {
    return undefined;
  }
}
