import { api } from './api-client.js';
import type { FilledField, QueueItem } from './types.js';

/** Persist only fields the host actually filled, bound to the live task and browser fence. */
export async function recordFilledFieldAudits(item: QueueItem, fields: FilledField[]): Promise<void> {
  if (!fields.length) return;
  if (
    !item.applyTaskId
    || !item.workerId
    || !item.attemptCount
    || item.cancelEpoch == null
    || !item.browserLeaseId
    || !item.browserFenceToken
    || !item.browserLeaseGeneration
  ) throw new Error('FIELD_AUDIT_FENCE_REQUIRED');

  await api('/api/worker/field-audit', {
    method: 'POST',
    body: JSON.stringify({
      jobKey: item.jobKey,
      taskId: item.applyTaskId,
      workerId: item.workerId,
      attempt: item.attemptCount,
      cancelEpoch: item.cancelEpoch,
      browserLeaseId: item.browserLeaseId,
      browserFenceToken: item.browserFenceToken,
      browserLeaseGeneration: item.browserLeaseGeneration,
      fields: fields.map((field) => ({
        name: field.name ?? field.label,
        label: field.label,
        value: field.value,
        sourceKind: field.sourceKind,
        sourceId: field.sourceId,
        canonicalKey: field.canonicalKey,
      })),
    }),
  });
}
