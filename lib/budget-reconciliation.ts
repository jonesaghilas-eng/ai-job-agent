import { createHash } from 'node:crypto';
import { prisma } from './db';
import { runAsOperator } from './tenant';
import { OUTCOME_UNKNOWN_HOLD_MS } from './budget';
import { JobEventType } from './events';

export const ORPHAN_RESERVATION_MS = 60 * 60 * 1000;
export const STALE_DISPATCHED_MS = 10 * 60 * 1000;
export const STALE_NOT_DISPATCHED_MS = 60 * 1000;

export type ReconcileReason =
  | 'NOT_DISPATCHED_LOCAL_DENIAL'
  | 'STALE_DISPATCHED'
  | 'OUTCOME_UNKNOWN_LOCKED'
  | 'UNKNOWN_COST_LOCKED'
  | 'PRE_DISPATCH_REVIEW'
  | 'PENDING_NOT_DISPATCHED'
  | 'ORPHAN_RESERVATION_REVIEW'
  | 'RECENT_ORPHAN'
  | 'STALE_DISPATCHED_REVIEW'
  | 'RECENT_DISPATCHED'
  | 'ACTIVE_EXTERNAL_RUN'
  | 'NO_ACTION';

export interface ReconcileAction {
  reservationId: string;
  userId: string;
  runId: string;
  reason: ReconcileReason;
  reservedUsd: number;
  proposed: Record<string, unknown>;
}

export interface ReconcileFilters {
  reservationId?: string;
  reservationIds?: string[];
  userId?: string;
}

function clampDate(ms: number): Date {
  return new Date(Math.max(0, ms));
}

const ACTIVE_EXTERNAL_RUN_STATUSES = [
  'PENDING',
  'STARTING',
  'RUNNING',
  'CREATE_UNCERTAIN',
  'UNKNOWN_EXTERNAL_STATE',
];

// Only these explicit pre-dispatch local error codes may result in a $0
// release. They are all produced before any provider request or dispatch
// receipt is created, so no provider was ever contacted and no cost was
// actually incurred.
export const ALLOWED_ZERO_COST_ERROR_CODES = new Set([
  'MODEL_REQUEST_POLICY_DENIED',
  'BUDGET_LIMIT_EXCEEDED',
  'LOCAL_MODEL_DISABLED',
  'REQUEST_VALIDATION_FAILED',
  'UNKNOWN_NORMAL_MODEL',
]);

function isLocalPreDispatchFailure(attempt: {
  id: string;
  status: string;
  error_code: string | null;
  dispatched_at: Date | null;
  provider_request_id: string | null;
  provider_reported_model: string | null;
}): boolean {
  return (
    attempt.status === 'NOT_DISPATCHED'
    && attempt.error_code != null
    && ALLOWED_ZERO_COST_ERROR_CODES.has(attempt.error_code)
    && attempt.dispatched_at == null
    && attempt.provider_request_id == null
    && attempt.provider_reported_model == null
  );
}

async function hasActiveExternalRun(reservationId: string): Promise<boolean> {
  const run = await prisma.externalAgentRun.findFirst({
    where: {
      budget_reservation_id: reservationId,
      status: { in: ACTIVE_EXTERNAL_RUN_STATUSES },
    },
    select: { id: true },
  });
  return Boolean(run);
}

function canonicalJson(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const entries = keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`);
  return `{${entries.join(',')}}`;
}

export function computePlanHash(actions: ReconcileAction[]): string {
  const ordered = [...actions].sort((a, b) => a.reservationId.localeCompare(b.reservationId));
  return createHash('sha256').update(canonicalJson(ordered)).digest('hex');
}

/**
 * Identify budget reservations that can be automatically reconciled.  This is
 * intentionally read-only and runs as an operator so it can scan all tenants.
 *
 * Safety rules:
 * - OUTCOME_UNKNOWN / UNKNOWN_COST are never released or settled automatically,
 *   no matter how much time has passed.
 * - Only a persistently proven NOT_DISPATCHED pre-dispatch local failure with an
 *   explicit error_code can be released with actualUsd=0.
 * - DISPATCHED without a provider outcome is moved to OUTCOME_UNKNOWN and its
 *   hold is extended; it is never assumed to cost $0.
 * - An active ExternalAgentRun blocks any release or state change.
 */
export async function identifyReconcilableReservations(
  filters?: ReconcileFilters,
): Promise<{ actions: ReconcileAction[]; untouched: ReconcileAction[] }> {
  return runAsOperator(async () => {
    const now = Date.now();
    const reservations = await prisma.budgetReservation.findMany({
      where: {
        status: { in: ['RESERVED'] },
        ...(filters?.reservationId ? { id: filters.reservationId } : {}),
        ...(filters?.reservationIds && filters.reservationIds.length > 0 ? { id: { in: filters.reservationIds } } : {}),
        ...(filters?.userId ? { user_id: filters.userId } : {}),
      },
      orderBy: { created_at: 'asc' },
    });

    const actions: ReconcileAction[] = [];
    const untouched: ReconcileAction[] = [];

    for (const reservation of reservations) {
      const activeExternalRun = await hasActiveExternalRun(reservation.id);

      if (activeExternalRun) {
        untouched.push({
          reservationId: reservation.id,
          userId: reservation.user_id,
          runId: reservation.run_id,
          reason: 'ACTIVE_EXTERNAL_RUN',
          reservedUsd: reservation.max_usd,
          proposed: { note: 'An active external agent run still holds this reservation.' },
        });
        continue;
      }

      const attempt = await prisma.modelCallAttempt.findFirst({
        where: { reservation_id: reservation.id },
        orderBy: { created_at: 'desc' },
      });

      if (!attempt) {
        const ageMs = now - reservation.created_at.getTime();
        if (ageMs > ORPHAN_RESERVATION_MS) {
          untouched.push({
            reservationId: reservation.id,
            userId: reservation.user_id,
            runId: reservation.run_id,
            reason: 'ORPHAN_RESERVATION_REVIEW',
            reservedUsd: reservation.max_usd,
            proposed: {
              note: 'Reservation has no model-call attempt and is older than one hour; requires operator review.',
            },
          });
        } else {
          untouched.push({
            reservationId: reservation.id,
            userId: reservation.user_id,
            runId: reservation.run_id,
            reason: 'RECENT_ORPHAN',
            reservedUsd: reservation.max_usd,
            proposed: { note: 'Reservation has no attempt yet; leaving for worker to settle.' },
          });
        }
        continue;
      }

      if (['OUTCOME_UNKNOWN', 'UNKNOWN_COST'].includes(attempt.status)) {
        // Fail-closed: these may only be resolved by verified provider evidence
        // or an explicit per-reservation operator action, never by the clock.
        untouched.push({
          reservationId: reservation.id,
          userId: reservation.user_id,
          runId: reservation.run_id,
          reason: attempt.status === 'UNKNOWN_COST' ? 'UNKNOWN_COST_LOCKED' : 'OUTCOME_UNKNOWN_LOCKED',
          reservedUsd: attempt.reserved_usd,
          proposed: {
            note: 'Outcome is unknown. It cannot be automatically settled, released, or assumed to cost $0.',
          },
        });
        continue;
      }

      if (['RESERVED', 'BLOCKED'].includes(attempt.status)) {
        untouched.push({
          reservationId: reservation.id,
          userId: reservation.user_id,
          runId: reservation.run_id,
          reason: 'PRE_DISPATCH_REVIEW',
          reservedUsd: attempt.reserved_usd,
          proposed: {
            attemptStatus: attempt.status,
            note: 'Pre-dispatch status is not a persistently proven NOT_DISPATCHED local denial; requires operator review.',
          },
        });
        continue;
      }

      if (attempt.status === 'NOT_DISPATCHED') {
        const attemptAgeMs = now - attempt.created_at.getTime();
        if (isLocalPreDispatchFailure(attempt) && attemptAgeMs > STALE_NOT_DISPATCHED_MS) {
          actions.push({
            reservationId: reservation.id,
            userId: reservation.user_id,
            runId: reservation.run_id,
            reason: 'NOT_DISPATCHED_LOCAL_DENIAL',
            reservedUsd: attempt.reserved_usd,
            proposed: {
              attemptId: attempt.id,
              reservationStatus: 'RELEASED',
              attemptStatus: 'SETTLED',
              actualUsd: 0,
              errorCode: attempt.error_code,
              note: 'Persistently proven pre-dispatch local denial; releasing with zero cost.',
            },
          });
        } else {
          untouched.push({
            reservationId: reservation.id,
            userId: reservation.user_id,
            runId: reservation.run_id,
            reason: 'PENDING_NOT_DISPATCHED',
            reservedUsd: attempt.reserved_usd,
            proposed: {
              hasErrorCode: attempt.error_code != null,
              note: 'NOT_DISPATCHED without a proven pre-dispatch failure or too recent to release.',
            },
          });
        }
        continue;
      }

      if (attempt.status === 'DISPATCHED') {
        const dispatchTime = attempt.dispatched_at
          ? attempt.dispatched_at.getTime()
          : attempt.created_at.getTime();
        const staleMs = now - dispatchTime;
        if (staleMs > STALE_DISPATCHED_MS && attempt.dispatched_at != null) {
          // Never assume $0; move the in-flight dispatch to OUTCOME_UNKNOWN
          // with a bounded hold so the operator can still review it.
          actions.push({
            reservationId: reservation.id,
            userId: reservation.user_id,
            runId: reservation.run_id,
            reason: 'STALE_DISPATCHED',
            reservedUsd: attempt.reserved_usd,
            proposed: {
              attemptId: attempt.id,
              dispatchedAt: attempt.dispatched_at.toISOString(),
              reservationStatus: 'RESERVED',
              attemptStatus: 'OUTCOME_UNKNOWN',
              errorCode: 'RECONCILE_STALE_DISPATCHED',
              holdMs: OUTCOME_UNKNOWN_HOLD_MS,
              note: 'Dispatch was recorded but no provider outcome was reported; moving to OUTCOME_UNKNOWN and extending hold.',
            },
          });
        } else {
          untouched.push({
            reservationId: reservation.id,
            userId: reservation.user_id,
            runId: reservation.run_id,
            reason: 'RECENT_DISPATCHED',
            reservedUsd: attempt.reserved_usd,
            proposed: {
              holdUntil: clampDate(dispatchTime + STALE_DISPATCHED_MS).toISOString(),
              note: 'Dispatch is still within the in-flight window; leaving for worker to settle.',
            },
          });
        }
        continue;
      }

      untouched.push({
        reservationId: reservation.id,
        userId: reservation.user_id,
        runId: reservation.run_id,
        reason: 'NO_ACTION',
        reservedUsd: attempt.reserved_usd,
        proposed: { attemptStatus: attempt.status, note: 'No automatic action for this state.' },
      });
    }

    return { actions, untouched };
  });
}

export interface ReconcileApplyResult {
  performed: number;
  skipped: number;
  details: { reservationId: string; reason: ReconcileReason; changed: number }[];
}

/**
 * Apply an explicit, per-reservation reconciliation plan.  The caller must
 * provide the exact plan hash computed by `computePlanHash` over the actions
 * identified for the same filters.  Every write uses CAS on the expected
 * reservation and attempt status; an action is only counted as performed if
 * rows actually changed.
 */
export async function applyReconciliation(args: {
  filters?: ReconcileFilters;
  planHash: string;
}): Promise<ReconcileApplyResult> {
  return runAsOperator(async () => {
    const { actions, untouched } = await identifyReconcilableReservations(args.filters);
    const actualHash = computePlanHash(actions);
    if (actualHash !== args.planHash) {
      // A worker may have started an external run between the operator dry-run
      // and the apply call. Surface that explicitly so the caller can retry.
      const activeRun = untouched.some((u) => u.reason === 'ACTIVE_EXTERNAL_RUN');
      if (activeRun) {
        throw new Error(`RECONCILE_ACTIVE_EXTERNAL_RUN: the plan changed because an external run is now active`);
      }
      throw new Error(
        `RECONCILE_PLAN_MISMATCH: the current plan hash ${actualHash} does not match the confirmed hash ${args.planHash}. Re-run the dry-run and confirm the new plan.`,
      );
    }

    const result: ReconcileApplyResult = { performed: 0, skipped: 0, details: [] };
    const now = new Date();

    for (const action of actions) {
      let changed = 0;

      await prisma.$transaction(async (tx) => {
        // Re-check inside the transaction: a worker may have started an
        // external run, or the reservation may have moved, between the dry-run
        // and the write.
        const activeExternalRun = await tx.externalAgentRun.findFirst({
          where: {
            budget_reservation_id: action.reservationId,
            status: { in: ACTIVE_EXTERNAL_RUN_STATUSES },
          },
          select: { id: true },
        });
        if (activeExternalRun) {
          throw new Error(`RECONCILE_ACTIVE_EXTERNAL_RUN: ${action.reservationId}`);
        }

        const attemptId = String(action.proposed.attemptId ?? '');
        if (!attemptId) {
          throw new Error(`RECONCILE_MISSING_ATTEMPT_ID: ${action.reservationId}`);
        }

        if (action.reason === 'NOT_DISPATCHED_LOCAL_DENIAL') {
          const [reservationUpdate, attemptUpdate] = await Promise.all([
            tx.budgetReservation.updateMany({
              where: {
                id: action.reservationId,
                user_id: action.userId,
                run_id: action.runId,
                status: 'RESERVED',
              },
              data: { status: 'RELEASED' },
            }),
            tx.modelCallAttempt.updateMany({
              where: {
                id: attemptId,
                user_id: action.userId,
                run_id: action.runId,
                reservation_id: action.reservationId,
                status: 'NOT_DISPATCHED',
                dispatched_at: null,
                provider_request_id: null,
                provider_reported_model: null,
                error_code: action.proposed.errorCode as string,
              },
              data: {
                status: 'SETTLED',
                actual_usd: 0,
                reconciled_at: now,
              },
            }),
          ]);

          if (reservationUpdate.count !== 1 || attemptUpdate.count !== 1) {
            throw new Error(
              `RECONCILE_CAS_FAILED: reservation=${reservationUpdate.count}, attempt=${attemptUpdate.count} for ${action.reservationId}/${attemptId}`,
            );
          }
          changed = reservationUpdate.count + attemptUpdate.count;

          const attempt = await tx.modelCallAttempt.findUnique({
            where: { id: attemptId },
            select: { call_attempt_key: true },
          });
          if (attempt) {
            await tx.jobEvent.create({
              data: {
                user_id: action.userId,
                run_id: action.runId,
                task_id: null,
                job_key: attempt.call_attempt_key,
                type: JobEventType.OUTCOME_RECORDED,
                payload: {
                  reservation_id: action.reservationId,
                  attempt_id: attemptId,
                  reason: action.reason,
                  reservation_status: 'RELEASED',
                  attempt_status: 'SETTLED',
                  actual_usd: 0,
                },
                source: 'reconciler',
                event_code: 'NOT_DISPATCHED_LOCAL_DENIAL',
                display_text: 'Budget reservation released after persistent local dispatch denial',
                occurred_at: now,
              },
            });
          }
        } else if (action.reason === 'STALE_DISPATCHED') {
          const holdUntil = clampDate(Date.now() + OUTCOME_UNKNOWN_HOLD_MS);
          const dispatchedAt = action.proposed.dispatchedAt
            ? new Date(String(action.proposed.dispatchedAt))
            : null;

          const [reservationUpdate, attemptUpdate] = await Promise.all([
            tx.budgetReservation.updateMany({
              where: {
                id: action.reservationId,
                user_id: action.userId,
                run_id: action.runId,
                status: 'RESERVED',
              },
              data: { expires_at: holdUntil },
            }),
            tx.modelCallAttempt.updateMany({
              where: {
                id: attemptId,
                user_id: action.userId,
                run_id: action.runId,
                reservation_id: action.reservationId,
                status: 'DISPATCHED',
                dispatched_at: dispatchedAt ? { equals: dispatchedAt } : undefined,
                provider_request_id: null,
                provider_reported_model: null,
                actual_usd: null,
              },
              data: {
                status: 'OUTCOME_UNKNOWN',
                error_code: 'RECONCILE_STALE_DISPATCHED',
              },
            }),
          ]);

          if (reservationUpdate.count !== 1 || attemptUpdate.count !== 1) {
            throw new Error(
              `RECONCILE_CAS_FAILED: reservation=${reservationUpdate.count}, attempt=${attemptUpdate.count} for ${action.reservationId}/${attemptId}`,
            );
          }
          changed = reservationUpdate.count + attemptUpdate.count;

          const attempt = await tx.modelCallAttempt.findUnique({
            where: { id: attemptId },
            select: { call_attempt_key: true },
          });
          if (attempt) {
            await tx.jobEvent.create({
              data: {
                user_id: action.userId,
                run_id: action.runId,
                task_id: null,
                job_key: attempt.call_attempt_key,
                type: JobEventType.OUTCOME_RECORDED,
                payload: {
                  reservation_id: action.reservationId,
                  attempt_id: attemptId,
                  reason: action.reason,
                  reservation_status: 'RESERVED',
                  attempt_status: 'OUTCOME_UNKNOWN',
                  hold_until: holdUntil.toISOString(),
                },
                source: 'reconciler',
                event_code: 'STALE_DISPATCHED',
                display_text: 'Stale dispatched model call moved to OUTCOME_UNKNOWN',
                occurred_at: now,
              },
            });
          }
        }
      });

      result.details.push({
        reservationId: action.reservationId,
        reason: action.reason,
        changed,
      });
      if (changed > 0) result.performed += 1;
      else result.skipped += 1;
    }

    return result;
  });
}
