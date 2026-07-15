import crypto from 'crypto';
import { prisma } from '../db';
import type {
  CompletedSourceFetch,
  SourceFetchGate,
  SourceFetchStore,
} from './coordinator';
import {
  sourceFetchSuccess,
  type SourceErrorCode,
  type SourceFetchResult,
} from './types';

export const SOURCE_BREAKER_THRESHOLD = 3;
export const SOURCE_BREAKER_BASE_COOLDOWN_MS = 60_000;
export const SOURCE_BREAKER_MAX_COOLDOWN_MS = 30 * 60_000;
export const SOURCE_HALF_OPEN_LEASE_MS = 30_000;

export type SourceCircuitMode = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

export interface CircuitSnapshot {
  state: string;
  consecutiveFailures: number;
  retryAt: Date | null;
  probeLeaseUntil: Date | null;
}

export type CircuitGateDecision =
  | { action: 'ALLOW'; probe: false }
  | { action: 'PROBE'; probe: true }
  | { action: 'DENY'; probe: false; errorCode: Extract<SourceErrorCode, 'CIRCUIT_OPEN' | 'CIRCUIT_HALF_OPEN_BUSY'>; retryAt: Date | null };

export function circuitGateDecision(snapshot: CircuitSnapshot, now: Date): CircuitGateDecision {
  if (snapshot.state === 'CLOSED') return { action: 'ALLOW', probe: false };
  if (snapshot.state === 'OPEN') {
    if (!snapshot.retryAt || snapshot.retryAt.getTime() <= now.getTime()) return { action: 'PROBE', probe: true };
    return { action: 'DENY', probe: false, errorCode: 'CIRCUIT_OPEN', retryAt: snapshot.retryAt };
  }
  if (snapshot.state === 'HALF_OPEN') {
    if (!snapshot.probeLeaseUntil || snapshot.probeLeaseUntil.getTime() <= now.getTime()) return { action: 'PROBE', probe: true };
    return { action: 'DENY', probe: false, errorCode: 'CIRCUIT_HALF_OPEN_BUSY', retryAt: snapshot.probeLeaseUntil };
  }
  // Unknown persisted state is treated as open, never as permission to hammer a source.
  return { action: 'DENY', probe: false, errorCode: 'CIRCUIT_OPEN', retryAt: snapshot.retryAt };
}

export function sourceCooldownMs(consecutiveFailures: number): number {
  const exponent = Math.max(0, consecutiveFailures - SOURCE_BREAKER_THRESHOLD);
  return Math.min(SOURCE_BREAKER_MAX_COOLDOWN_MS, SOURCE_BREAKER_BASE_COOLDOWN_MS * (2 ** exponent));
}

export function circuitFailureTransition(input: {
  snapshot: CircuitSnapshot;
  probe: boolean;
  result: Pick<SourceFetchResult, 'retryAt'>;
  now: Date;
}): { state: SourceCircuitMode; consecutiveFailures: number; retryAt: Date | null } {
  const consecutiveFailures = input.snapshot.consecutiveFailures + 1;
  const providerRetry = input.result.retryAt ? new Date(input.result.retryAt) : null;
  const validProviderRetry = providerRetry && !Number.isNaN(providerRetry.getTime()) && providerRetry.getTime() > input.now.getTime()
    ? providerRetry
    : null;
  const shouldOpen = input.probe || consecutiveFailures >= SOURCE_BREAKER_THRESHOLD || Boolean(validProviderRetry);
  return {
    state: shouldOpen ? 'OPEN' : 'CLOSED',
    consecutiveFailures,
    retryAt: shouldOpen
      ? validProviderRetry ?? new Date(input.now.getTime() + sourceCooldownMs(consecutiveFailures))
      : null,
  };
}

export function sourceQueryKey(query: string): string {
  return crypto.createHash('sha256').update(query.trim().toLowerCase().replace(/\s+/g, ' ')).digest('hex');
}

function snapshot(row: {
  state: string;
  consecutive_failures: number;
  retry_at: Date | null;
  probe_lease_until: Date | null;
}): CircuitSnapshot {
  return {
    state: row.state,
    consecutiveFailures: row.consecutive_failures,
    retryAt: row.retry_at,
    probeLeaseUntil: row.probe_lease_until,
  };
}

function blockedResult(
  cursor: string | null,
  errorCode: Extract<SourceErrorCode, 'CIRCUIT_OPEN' | 'CIRCUIT_HALF_OPEN_BUSY'>,
  retryAt: Date | null,
): SourceFetchResult {
  return {
    items: [],
    nextCursor: cursor,
    exhausted: false,
    health: 'UNAVAILABLE',
    errorCode,
    retryAt: retryAt?.toISOString() ?? null,
  };
}

export function createPrismaSourceFetchStore(input: {
  userId: string;
  scopeId: string;
  now?: () => Date;
}): SourceFetchStore {
  const clock = input.now ?? (() => new Date());

  return {
    async prepare(sourceId, request): Promise<SourceFetchGate> {
      const queryKey = sourceQueryKey(request.query);
      const cursor = await prisma.sourceCursorState.upsert({
        where: {
          user_id_source_scope_id_query_key: {
            user_id: input.userId,
            source: sourceId,
            scope_id: input.scopeId,
            query_key: queryKey,
          },
        },
        update: {},
        create: {
          user_id: input.userId,
          source: sourceId,
          scope_id: input.scopeId,
          query_key: queryKey,
        },
      });
      if (cursor.exhausted) {
        return { prepared: null, result: sourceFetchSuccess([], cursor.cursor, true) };
      }

      let circuit = await prisma.sourceCircuitState.upsert({
        where: { user_id_source: { user_id: input.userId, source: sourceId } },
        update: {},
        create: { user_id: input.userId, source: sourceId },
      });
      const now = clock();
      let decision = circuitGateDecision(snapshot(circuit), now);
      let probe = false;
      if (decision.action === 'PROBE') {
        const claimed = await prisma.sourceCircuitState.updateMany({
          where: {
            id: circuit.id,
            user_id: input.userId,
            state: circuit.state,
            updated_at: circuit.updated_at,
            retry_at: circuit.retry_at,
            probe_lease_until: circuit.probe_lease_until,
          },
          data: {
            state: 'HALF_OPEN',
            probe_lease_until: new Date(now.getTime() + SOURCE_HALF_OPEN_LEASE_MS),
          },
        });
        if (claimed.count === 1) {
          probe = true;
        } else {
          circuit = await prisma.sourceCircuitState.findFirstOrThrow({
            where: { id: circuit.id, user_id: input.userId },
          });
          decision = circuitGateDecision(snapshot(circuit), now);
          if (decision.action !== 'ALLOW') {
            const retryAt = decision.action === 'DENY'
              ? decision.retryAt
              : circuit.probe_lease_until;
            return {
              prepared: null,
              result: blockedResult(cursor.cursor, 'CIRCUIT_HALF_OPEN_BUSY', retryAt),
            };
          }
        }
      } else if (decision.action === 'DENY') {
        return {
          prepared: null,
          result: blockedResult(cursor.cursor, decision.errorCode, decision.retryAt),
        };
      }

      const run = await prisma.sourceRun.create({
        data: {
          user_id: input.userId,
          source: sourceId,
          status: 'RUNNING',
          health: 'HEALTHY',
          query_key: queryKey,
          cursor: cursor.cursor,
        },
      });
      return {
        prepared: {
          sourceId,
          cursorStateId: cursor.id,
          runId: run.id,
          expectedCursor: cursor.cursor,
          probe,
        },
        result: null,
      };
    },

    async recordFetchFailure(attempt) {
      const now = clock();
      await prisma.$transaction(async (tx) => {
        const circuit = await tx.sourceCircuitState.findFirstOrThrow({
          where: { user_id: input.userId, source: attempt.prepared.sourceId },
        });
        const transition = circuitFailureTransition({
          snapshot: snapshot(circuit),
          probe: attempt.prepared.probe,
          result: attempt.result,
          now,
        });
        await tx.sourceCircuitState.update({
          where: { id: circuit.id },
          data: {
            state: transition.state,
            consecutive_failures: transition.consecutiveFailures,
            retry_at: transition.retryAt,
            probe_lease_until: null,
            last_error_code: attempt.result.errorCode ?? 'UNKNOWN',
            last_failure_at: now,
          },
        });
        await tx.sourceRun.update({
          where: { id: attempt.prepared.runId },
          data: {
            status: 'FAILED',
            health: attempt.result.health,
            error: attempt.result.errorCode ?? 'UNKNOWN',
            error_code: attempt.result.errorCode ?? 'UNKNOWN',
            retry_at: transition.retryAt,
            finished_at: now,
          },
        });
      });
    },

    async commitSuccessfulFetches(attempts) {
      if (attempts.length === 0) return;
      const now = clock();
      await prisma.$transaction(async (tx) => {
        for (const attempt of attempts) {
          const advanced = await tx.sourceCursorState.updateMany({
            where: {
              id: attempt.prepared.cursorStateId,
              user_id: input.userId,
              cursor: attempt.prepared.expectedCursor,
            },
            data: {
              cursor: attempt.result.nextCursor,
              exhausted: attempt.result.exhausted,
              last_success_at: now,
            },
          });
          if (advanced.count === 0) {
            const current = await tx.sourceCursorState.findFirstOrThrow({
              where: { id: attempt.prepared.cursorStateId, user_id: input.userId },
            });
            const alreadyCommitted = current.cursor === attempt.result.nextCursor
              && current.exhausted === attempt.result.exhausted;
            if (!alreadyCommitted) throw new Error(`SOURCE_CURSOR_CONFLICT:${attempt.prepared.sourceId}`);
          }
          await tx.sourceCircuitState.update({
            where: {
              user_id_source: {
                user_id: input.userId,
                source: attempt.prepared.sourceId,
              },
            },
            data: {
              state: 'CLOSED',
              consecutive_failures: 0,
              retry_at: null,
              probe_lease_until: null,
              last_error_code: null,
              last_success_at: now,
            },
          });
          await tx.sourceRun.update({
            where: { id: attempt.prepared.runId },
            data: {
              status: 'OK',
              health: attempt.result.health,
              fetched: attempt.result.items.length,
              next_cursor: attempt.result.nextCursor,
              error: null,
              error_code: attempt.result.errorCode,
              retry_at: attempt.result.retryAt ? new Date(attempt.result.retryAt) : null,
              finished_at: now,
            },
          });
        }
      });
    },

    async recordProcessingFailure(attempts: CompletedSourceFetch[], error: unknown) {
      if (attempts.length === 0) return;
      const message = (error instanceof Error ? error.message : String(error)).slice(0, 1_000);
      await prisma.sourceRun.updateMany({
        where: {
          user_id: input.userId,
          id: { in: attempts.map((attempt) => attempt.prepared.runId) },
          status: 'RUNNING',
        },
        data: {
          status: 'PROCESSING_FAILED',
          error: message,
          error_code: 'PROCESSING_FAILED',
          finished_at: clock(),
        },
      });
    },
  };
}
