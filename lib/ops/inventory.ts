import { prisma } from '@/lib/db';

export type InventoryKind = 'dead_letter' | 'apply_task' | 'external_run' | 'budget_reservation';

export type InventoryDisposition =
  | 'safe_to_archive'
  | 'retryable'
  | 'submission_unsafe'
  | 'operator_review';

export interface InventoryItem {
  id: string;
  kind: InventoryKind;
  userId: string;
  status: string;
  createdAt: Date;
  disposition: InventoryDisposition;
  reason: string;
  piiRedacted: Record<string, unknown>;
}

export interface ProductionInventory {
  generatedAt: Date;
  dryRun: boolean;
  items: InventoryItem[];
  totals: Record<InventoryDisposition, number>;
}

const SUBMIT_TASK_PATTERNS = /SUBMIT|BROWSER_APPLY|FINAL_SUBMIT|CONFIRM_SUBMIT/i;

const SUBMISSION_UNSAFE_TASK_STATUSES = new Set([
  'SUBMIT_UNVERIFIED',
  'POSSIBLY_COMMITTED',
  'UNKNOWN_EXTERNAL_STATE',
]);

const RETRYABLE_TASK_STATUSES = new Set([
  'QUEUED',
  'PREPARING',
  'BROWSER_RUNNING',
  'RETRY_SCHEDULED',
]);

const HUMAN_BLOCK_TASK_STATUSES = new Set(['BLOCKED_HUMAN', 'PAUSED']);

const KNOWN_RETRYABLE_DEAD_LETTER_TYPES = new Set(['SCORING', 'FETCH', 'DRAFTING']);

const KNOWN_TERMINAL_DEAD_LETTER_TYPES = new Set(['PARSE', 'VALIDATE']);

const REDACTED = '<redacted>';

/**
 * Recursively walk a value and return an object that contains *only* the keys
 * explicitly listed in the allowlist.  Any disallowed key, array element, or
 * nested object is replaced with `<redacted>` (for strings) or `true` (for
 * everything else) so arbitrary payload text can never leak.
 */
export function redactWithAllowlist(
  value: unknown,
  allowlist: Record<string, 'keep' | 'json' | Record<string, 'keep' | 'json' | Record<string, unknown>>>,
): unknown {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'string') return REDACTED;
    if (typeof value === 'number' || typeof value === 'boolean') return REDACTED;
    return value;
  }

  if (Array.isArray(value)) {
    return value.map((item) => redactWithAllowlist(item, allowlist));
  }

  const obj = value as Record<string, unknown>;
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(obj)) {
    const rule = allowlist[key];
    if (!rule) {
      result[key] = true; // redact whole field
    } else if (rule === 'keep') {
      if (typeof obj[key] === 'string' || typeof obj[key] === 'number' || typeof obj[key] === 'boolean') {
        result[key] = obj[key];
      } else {
        result[key] = REDACTED;
      }
    } else if (rule === 'json') {
      result[key] = '<object>';
    } else if (typeof rule === 'object') {
      result[key] = redactWithAllowlist(obj[key], rule as Record<string, unknown> as never);
    } else {
      result[key] = true;
    }
  }
  return result;
}

function redactDeadLetter(letter: {
  id: string;
  task_type: string;
  attempts: number;
  created_at: Date;
  last_error?: string | null;
  payload?: unknown;
}): Record<string, unknown> {
  return {
    id: letter.id,
    task_type: letter.task_type,
    attempts: letter.attempts,
    has_payload: letter.payload != null,
    last_error_present: letter.last_error != null && letter.last_error.length > 0,
    created_at: letter.created_at,
  };
}

function redactApplyTask(task: {
  id: string;
  status: string;
  phase: string | null;
  job_id: string;
  attempt_count: number;
  cancel_epoch: number;
  created_at: Date;
  updated_at: Date;
  last_error?: string | null;
}): Record<string, unknown> {
  return {
    id: task.id,
    status: task.status,
    phase: task.phase,
    job_id: task.job_id,
    attempt_count: task.attempt_count,
    cancel_epoch: task.cancel_epoch,
    last_error_present: task.last_error != null && task.last_error.length > 0,
    created_at: task.created_at,
    updated_at: task.updated_at,
  };
}

function redactExternalRun(run: {
  id: string;
  status: string;
  engine: string;
  job_key: string;
  attempt_key: string;
  created_at: Date;
  updated_at: Date;
  deadline_at: Date | null;
  heartbeat_at: Date | null;
}): Record<string, unknown> {
  return {
    id: run.id,
    status: run.status,
    engine: run.engine,
    job_key: run.job_key,
    attempt_key: run.attempt_key,
    deadline_at: run.deadline_at,
    heartbeat_at: run.heartbeat_at,
    created_at: run.created_at,
    updated_at: run.updated_at,
  };
}

function redactBudgetReservation(reservation: {
  id: string;
  status: string;
  run_id: string;
  node: string;
  model: string;
  max_usd: number;
  actual_usd: number | null;
  expires_at: Date;
  created_at: Date;
  updated_at: Date;
}): Record<string, unknown> {
  return {
    id: reservation.id,
    status: reservation.status,
    run_id: reservation.run_id,
    node: reservation.node,
    model: reservation.model,
    max_usd: reservation.max_usd,
    actual_usd: reservation.actual_usd,
    expires_at: reservation.expires_at,
    created_at: reservation.created_at,
    updated_at: reservation.updated_at,
  };
}

function isSubmitTaskType(type: string): boolean {
  return SUBMIT_TASK_PATTERNS.test(type);
}

function classifyDeadLetter(taskType: string, attempts: number): InventoryDisposition {
  if (isSubmitTaskType(taskType)) return 'submission_unsafe';
  if (attempts >= 5 && (KNOWN_TERMINAL_DEAD_LETTER_TYPES.has(taskType) || KNOWN_RETRYABLE_DEAD_LETTER_TYPES.has(taskType))) {
    return 'safe_to_archive';
  }
  if (attempts < 5 && KNOWN_RETRYABLE_DEAD_LETTER_TYPES.has(taskType)) {
    return 'retryable';
  }
  // We do not infer safety from free-text error messages.  Default uncertain
  // operational leftovers to operator review.
  return 'operator_review';
}

async function taskHasSubmissionCorrelation(taskId: string, jobId: string, userId: string): Promise<boolean> {
  const [intent, grant, preparedActions] = await Promise.all([
    prisma.submissionIntent.findFirst({
      where: { user_id: userId, job_key: jobId, status: { in: ['PREPARED', 'IN_FLIGHT', 'RECOVERING', 'FAILED'] } },
      select: { id: true },
    }),
    prisma.sideEffectGrant.findFirst({
      where: {
        user_id: userId,
        task_id: taskId,
        kind: 'FINAL_SUBMIT',
        status: { in: ['CONSUMED', 'COMPLETED', 'POSSIBLY_COMMITTED'] },
      },
      select: { id: true },
    }),
    prisma.preparedBrowserAction.findMany({
      where: { user_id: userId, apply_task_id: taskId, purpose: { contains: 'SUBMIT' } },
      select: { id: true },
    }),
  ]);
  if (intent || grant) return true;

  if (preparedActions.length > 0) {
    const proposalIds = preparedActions.map((p) => p.id);
    const receipt = await prisma.browserActionReceipt.findFirst({
      where: { user_id: userId, proposal_id: { in: proposalIds }, decision: { in: ['ALLOW', 'HOST_HANDLED'] } },
      select: { id: true },
    });
    if (receipt) return true;
  }

  return false;
}

async function classifyApplyTask(
  task: { id: string; user_id: string; status: string; job_id: string; phase: string | null },
): Promise<{ disposition: InventoryDisposition; reason: string }> {
  if (SUBMISSION_UNSAFE_TASK_STATUSES.has(task.status)) {
    return {
      disposition: 'submission_unsafe',
      reason: `Apply task in ${task.status}; a final submit may have left external state. Manual verification required before any action.`,
    };
  }

  const phaseIsSubmit = task.phase != null && isSubmitTaskType(task.phase);
  if (phaseIsSubmit) {
    const hasCorrelation = await taskHasSubmissionCorrelation(task.id, task.job_id, task.user_id);
    if (hasCorrelation) {
      return {
        disposition: 'submission_unsafe',
        reason: `Apply task is in a submit phase (${task.phase}) and has correlated SubmissionIntent, grant or receipt.`,
      };
    }
    return {
      disposition: 'operator_review',
      reason: `Apply task is in a submit phase (${task.phase}); default uncertain until correlated intent is verified.`,
    };
  }

  if (RETRYABLE_TASK_STATUSES.has(task.status)) {
    return {
      disposition: 'retryable',
      reason: `Active apply task in ${task.status}; may resume when worker and dependencies are ready.`,
    };
  }

  if (HUMAN_BLOCK_TASK_STATUSES.has(task.status)) {
    return {
      disposition: 'operator_review',
      reason: `Task is blocked on a human gate (${task.status}); not a submission risk, but needs operator decision.`,
    };
  }

  if (task.status === 'SKIPPED') {
    return {
      disposition: 'safe_to_archive',
      reason: 'Task was explicitly skipped and is not in a submit phase; no external side effects expected.',
    };
  }

  if (task.status === 'FAILED') {
    const hasCorrelation = await taskHasSubmissionCorrelation(task.id, task.job_id, task.user_id);
    if (hasCorrelation) {
      return {
        disposition: 'submission_unsafe',
        reason: 'Failed apply task has correlated SubmissionIntent, grant or receipt; external state may be uncertain.',
      };
    }
    return {
      disposition: 'operator_review',
      reason: 'Failed apply task with no submit correlation is still uncertain because the failure may have left external state.',
    };
  }

  return {
    disposition: 'operator_review',
    reason: `Apply task status ${task.status} requires manual review; do not infer safety from status alone.`,
  };
}

async function externalRunHasSubmitCorrelation(run: { id: string; user_id: string; job_key: string }): Promise<boolean> {
  const [task, intent, grant] = await Promise.all([
    prisma.applyTask.findFirst({
      where: { user_id: run.user_id, job_id: run.job_key, status: { in: ['SUBMIT_UNVERIFIED', 'POSSIBLY_COMMITTED', 'UNKNOWN_EXTERNAL_STATE'] } },
      select: { id: true },
    }),
    prisma.submissionIntent.findFirst({
      where: { user_id: run.user_id, job_key: run.job_key, status: { in: ['PREPARED', 'IN_FLIGHT', 'RECOVERING', 'FAILED'] } },
      select: { id: true },
    }),
    prisma.sideEffectGrant.findFirst({
      where: { user_id: run.user_id, job_key: run.job_key, kind: 'FINAL_SUBMIT', status: { in: ['CONSUMED', 'COMPLETED', 'POSSIBLY_COMMITTED'] } },
      select: { id: true },
    }),
  ]);
  return Boolean(task || intent || grant);
}

function classifyExternalRun(
  run: { status: string; deadline_at: Date | null; heartbeat_at: Date | null; created_at: Date },
  now: Date,
  hasSubmitCorrelation: boolean,
): { disposition: InventoryDisposition; reason: string } {
  const staleBefore = new Date(now.getTime() - 45_000);

  if (run.status === 'CREATE_UNCERTAIN' || run.status === 'UNKNOWN_EXTERNAL_STATE') {
    return {
      disposition: 'submission_unsafe',
      reason: `External agent run in ${run.status}; engine may have created or modified external state. Do not re-queue automatically.`,
    };
  }

  if (['PENDING', 'STARTING', 'RUNNING'].includes(run.status)) {
    const isStale =
      (run.deadline_at && run.deadline_at < now) ||
      (run.heartbeat_at && run.heartbeat_at < staleBefore) ||
      (!run.heartbeat_at && run.created_at < staleBefore);
    if (isStale) {
      return {
        disposition: 'operator_review',
        reason: `External run in ${run.status} appears stale (deadline/heartbeat exceeded). Verify before retry.`,
      };
    }
    return {
      disposition: 'retryable',
      reason: `External run in ${run.status} and still within heartbeat/deadline; may continue or be cancelled.`,
    };
  }

  if (run.status === 'FAILED' || run.status === 'CANCELLED') {
    if (hasSubmitCorrelation) {
      return {
        disposition: 'submission_unsafe',
        reason: `External agent run ended in ${run.status} but is correlated with a SubmissionIntent or submit-phase task.`,
      };
    }
    // A failed/cancelled run with no submit correlation is still not safe based
    // on status alone; it is treated as operator_review unless it is a known
    // non-submit run whose ApplyTask is also terminal and safe.  We default
    // uncertain per the audit requirement.
    return {
      disposition: 'operator_review',
      reason: `External agent run ended in ${run.status}; do not infer safety from terminal status alone.`,
    };
  }

  return {
    disposition: 'operator_review',
    reason: `External run status ${run.status} requires manual review.`,
  };
}

async function reservationHasActiveCorrelation(reservation: {
  id: string;
  user_id: string;
  run_id: string;
}): Promise<{ active: boolean; uncertain: boolean; dispatched: boolean }> {
  const [externalRun, attempt] = await Promise.all([
    prisma.externalAgentRun.findFirst({
      where: {
        user_id: reservation.user_id,
        budget_reservation_id: reservation.id,
        status: { in: ['PENDING', 'STARTING', 'RUNNING', 'CREATE_UNCERTAIN', 'UNKNOWN_EXTERNAL_STATE'] },
      },
      select: { id: true, status: true },
    }),
    prisma.modelCallAttempt.findFirst({
      where: { user_id: reservation.user_id, reservation_id: reservation.id },
      orderBy: { created_at: 'desc' },
      select: { status: true },
    }),
  ]);

  const uncertain = Boolean(
    externalRun && (externalRun.status === 'CREATE_UNCERTAIN' || externalRun.status === 'UNKNOWN_EXTERNAL_STATE'),
  );
  const active = Boolean(externalRun);
  const dispatched = Boolean(attempt && ['DISPATCHED', 'OUTCOME_UNKNOWN', 'UNKNOWN_COST'].includes(attempt.status));
  return { active, uncertain, dispatched };
}

async function classifyBudgetReservation(
  reservation: { id: string; user_id: string; run_id: string; expires_at: Date; status: string },
  now: Date,
): Promise<{ disposition: InventoryDisposition; reason: string }> {
  const correlation = await reservationHasActiveCorrelation(reservation);

  if (correlation.uncertain) {
    return {
      disposition: 'submission_unsafe',
      reason: 'Budget reservation is linked to an external run in an uncertain state; the engine may have modified external state.',
    };
  }

  if (correlation.active || correlation.dispatched) {
    return {
      disposition: 'operator_review',
      reason: 'Budget reservation has an active external run or an in-flight/unknown model call; review before release.',
    };
  }

  if (reservation.status !== 'RESERVED') {
    return {
      disposition: 'safe_to_archive',
      reason: `Budget reservation is already ${reservation.status}; no outstanding hold.`,
    };
  }

  if (reservation.expires_at < now) {
    return {
      disposition: 'safe_to_archive',
      reason: 'Budget reservation has expired with no active or uncertain correlation.',
    };
  }

  return {
    disposition: 'operator_review',
    reason: 'Active budget reservation with no active or uncertain correlation; verify before release.',
  };
}

export async function collectProductionInventory(dryRun = true, now = new Date()): Promise<ProductionInventory> {
  const [deadLetters, applyTasks, externalRuns, budgetReservations] = await Promise.all([
    prisma.deadLetter.findMany({
      where: { resolved_at: null, archived_at: null },
      orderBy: { created_at: 'desc' },
    }),
    prisma.applyTask.findMany({
      where: {
        status: {
          in: [
            'SUBMIT_UNVERIFIED',
            'POSSIBLY_COMMITTED',
            'UNKNOWN_EXTERNAL_STATE',
            'QUEUED',
            'PREPARING',
            'BROWSER_RUNNING',
            'BLOCKED_HUMAN',
            'PAUSED',
            'FAILED',
            'SKIPPED',
            'RETRY_SCHEDULED',
          ],
        },
      },
      orderBy: { created_at: 'desc' },
    }),
    prisma.externalAgentRun.findMany({
      where: {
        status: {
          in: [
            'CREATE_UNCERTAIN',
            'UNKNOWN_EXTERNAL_STATE',
            'FAILED',
            'CANCELLED',
            'PENDING',
            'STARTING',
            'RUNNING',
          ],
        },
      },
      orderBy: { created_at: 'desc' },
    }),
    prisma.budgetReservation.findMany({
      where: { status: { in: ['RESERVED', 'RELEASED', 'RECONCILED'] } },
      orderBy: { created_at: 'desc' },
    }),
  ]);

  const items: InventoryItem[] = [];

  for (const letter of deadLetters) {
    const disposition = classifyDeadLetter(letter.task_type, letter.attempts);
    const reason = disposition === 'submission_unsafe'
      ? 'Dead letter for a submission-related task; requires explicit operator review.'
      : `Dead letter type ${letter.task_type}, attempts=${letter.attempts}; disposition=${disposition}`;
    items.push({
      id: letter.id,
      kind: 'dead_letter',
      userId: letter.user_id,
      status: letter.task_type,
      createdAt: letter.created_at,
      disposition,
      reason,
      piiRedacted: redactDeadLetter(letter),
    });
  }

  for (const task of applyTasks) {
    const { disposition, reason } = await classifyApplyTask(task);
    items.push({
      id: task.id,
      kind: 'apply_task',
      userId: task.user_id,
      status: task.status,
      createdAt: task.created_at,
      disposition,
      reason,
      piiRedacted: redactApplyTask(task),
    });
  }

  for (const run of externalRuns) {
    const hasSubmit = await externalRunHasSubmitCorrelation(run);
    const { disposition, reason } = classifyExternalRun(run, now, hasSubmit);
    items.push({
      id: run.id,
      kind: 'external_run',
      userId: run.user_id,
      status: run.status,
      createdAt: run.created_at,
      disposition,
      reason,
      piiRedacted: redactExternalRun(run),
    });
  }

  for (const reservation of budgetReservations) {
    const { disposition, reason } = await classifyBudgetReservation(reservation, now);
    items.push({
      id: reservation.id,
      kind: 'budget_reservation',
      userId: reservation.user_id,
      status: reservation.status,
      createdAt: reservation.created_at,
      disposition,
      reason,
      piiRedacted: redactBudgetReservation(reservation),
    });
  }

  const totals: Record<InventoryDisposition, number> = {
    safe_to_archive: 0,
    retryable: 0,
    submission_unsafe: 0,
    operator_review: 0,
  };
  for (const item of items) totals[item.disposition] += 1;

  return { generatedAt: now, dryRun, items, totals };
}

export interface InventoryActionResult {
  archived: number;
  resolved: number;
  skipped: number;
  auditEvents: number;
}

function validateArchiveReason(reason: string): void {
  if (!reason || reason.length < 5 || reason.length > 240) {
    throw new Error('INVENTORY_REASON_REQUIRED: archive/resolve reason must be between 5 and 240 characters');
  }
}

/**
 * Operator archive action.  Only dead letters classified as `safe_to_archive`
 * may be archived.  Retryable, operator-review and submission-unsafe items are
 * skipped; unsafe items must use the per-item two-step confirmation procedure.
 * The dead-letter update and the audit JobEvent are written in one transaction.
 */
export async function archiveItems(
  itemIds: string[],
  reason: string,
  now = new Date(),
): Promise<InventoryActionResult> {
  validateArchiveReason(reason);
  const inventory = await collectProductionInventory(false, now);
  const selected = new Map(itemIds.map((id) => [id, true]));
  const toArchive = inventory.items.filter((item) => selected.has(item.id));

  const result: InventoryActionResult = { archived: 0, resolved: 0, skipped: 0, auditEvents: 0 };

  for (const item of toArchive) {
    if (item.disposition !== 'safe_to_archive') {
      result.skipped += 1;
      continue;
    }
    if (item.kind !== 'dead_letter') {
      result.skipped += 1;
      continue;
    }

    const [updated] = await prisma.$transaction([
      prisma.deadLetter.update({
        where: { id: item.id, user_id: item.userId },
        data: { archived_at: now, archive_reason: reason },
      }),
      prisma.jobEvent.create({
        data: {
          user_id: item.userId,
          job_key: 'operator-inventory',
          type: 'OUTCOME_RECORDED',
          event_code: 'INVENTORY_ARCHIVE',
          payload: {
            inventory_id: item.id,
            kind: item.kind,
            disposition: item.disposition,
            reason,
          },
          occurred_at: now,
        },
      }),
    ]);
    if (updated) {
      result.archived += 1;
      result.auditEvents += 1;
    }
  }

  return result;
}

/**
 * Operator resolve action.  Only dead letters classified as `operator_review`
 * may be resolved (hidden) after an explicit review.  Retryable items are
 * left for the worker to re-process; submission-unsafe items remain visible
 * until their external side effects are confirmed.  The dead-letter update and
 * the audit JobEvent are written in one transaction.
 */
export async function resolveItems(
  itemIds: string[],
  reason: string,
  now = new Date(),
): Promise<InventoryActionResult> {
  validateArchiveReason(reason);
  const inventory = await collectProductionInventory(false, now);
  const selected = new Map(itemIds.map((id) => [id, true]));
  const toResolve = inventory.items.filter((item) => selected.has(item.id));

  const result: InventoryActionResult = { archived: 0, resolved: 0, skipped: 0, auditEvents: 0 };

  for (const item of toResolve) {
    if (item.disposition !== 'operator_review') {
      result.skipped += 1;
      continue;
    }
    if (item.kind !== 'dead_letter') {
      result.skipped += 1;
      continue;
    }

    const [updated] = await prisma.$transaction([
      prisma.deadLetter.update({
        where: { id: item.id, user_id: item.userId },
        data: { resolved_at: now },
      }),
      prisma.jobEvent.create({
        data: {
          user_id: item.userId,
          job_key: 'operator-inventory',
          type: 'OUTCOME_RECORDED',
          event_code: 'INVENTORY_RESOLVE',
          payload: {
            inventory_id: item.id,
            kind: item.kind,
            disposition: item.disposition,
            reason,
          },
          occurred_at: now,
        },
      }),
    ]);
    if (updated) {
      result.resolved += 1;
      result.auditEvents += 1;
    }
  }

  return result;
}

/**
 * Record an operator review for an `operator_review` or `submission_unsafe`
 * inventory item.  This writes an audit JobEvent and deliberately does NOT
 * mutate the underlying item; the item stays visible for further review.
 */
export async function recordOperatorReview(
  itemId: string,
  userId: string,
  operatorId: string,
  reason: string,
  now = new Date(),
): Promise<{ eventId: string }> {
  validateArchiveReason(reason);
  if (!operatorId || operatorId.length < 1) {
    throw new Error('INVENTORY_OPERATOR_ID_REQUIRED');
  }
  if (!userId) {
    throw new Error('INVENTORY_USER_ID_REQUIRED');
  }

  const inventory = await collectProductionInventory(false, now);
  const item = inventory.items.find((i) => i.id === itemId && i.userId === userId);
  if (!item) {
    throw new Error('INVENTORY_ITEM_NOT_FOUND');
  }
  if (item.disposition !== 'operator_review' && item.disposition !== 'submission_unsafe') {
    throw new Error('INVENTORY_REVIEW_DISPOSITION_INVALID: review only applies to operator_review or submission_unsafe items');
  }

  const event = await prisma.jobEvent.create({
    data: {
      user_id: userId,
      job_key: 'operator-inventory',
      type: 'OUTCOME_RECORDED',
      event_code: 'INVENTORY_REVIEWED',
      payload: {
        inventory_id: item.id,
        kind: item.kind,
        disposition: item.disposition,
        reason,
        operator_id: operatorId,
      },
      occurred_at: now,
    },
  });

  return { eventId: event.id };
}
