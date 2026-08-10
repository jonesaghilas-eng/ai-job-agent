import http from 'node:http';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { QueueItem } from './types.js';
import {
  getDispatchStatus,
  markStagehandBudgetUnknown,
  reconcileStagehandBudget,
  releaseStagehandBudget,
  reserveStagehandBudget,
  STAGEHAND_CALL_MAX_USD,
  STAGEHAND_MODEL,
} from './budget.js';
import { api } from './api-client.js';

// A Stagehand observation prompt is text-only. Keeping this small makes the
// per-call reservation an actual upper bound instead of an optimistic guess.
const MAX_REQUEST_BYTES = 20 * 1024;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

export type StagehandModelGateway = { url: string; authToken: string; stop: () => Promise<void> };

function secretMatches(actual: string, expected: string): boolean {
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function sensitiveValues(item: QueueItem): string[] {
  return [...new Set([
    ...Object.values(item.applyAccount ?? {}),
    ...Object.values(item.applyProfile ?? {}),
    ...Object.values(item.transientAnswers ?? {}),
  ].flatMap((value) => typeof value === 'string' && value.trim().length >= 4 ? [value.trim().toLocaleLowerCase('sv-SE')] : []))];
}

function containsSensitive(serialized: string, denied: string[]): boolean {
  const haystack = serialized.toLocaleLowerCase('sv-SE');
  return denied.some((value) => haystack.includes(value));
}

function boundedTokens(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? Math.min(512, Math.max(1, Math.floor(n))) : 512;
}

export function estimateStagehandReservationUsd(inputBytes: number, maxTokens: number): number {
  const inputTokens = Math.ceil(Math.max(0, inputBytes) / 3);
  const estimate = ((inputTokens * 0.09) + (maxTokens * 0.18)) / 1_000_000;
  return Math.max(0.000_001, Math.ceil(estimate * 1.25 * 1_000_000) / 1_000_000);
}

const PRE_DISPATCH_STATUSES = new Set(['NOT_DISPATCHED', 'RESERVED', 'BLOCKED']);
const DISPATCHED_OR_UNKNOWN_STATUSES = new Set(['DISPATCHED', 'OUTCOME_UNKNOWN', 'UNKNOWN_COST']);

async function resolveUncertainStagehandOutcome(
  reservationId: string,
  userId: string,
  error: unknown,
): Promise<'RELEASED' | 'OUTCOME_UNKNOWN' | 'SETTLED'> {
  const errorCode = error instanceof Error ? error.message : 'STAGEHAND_PROVIDER_RESULT_UNKNOWN';
  const status = await getDispatchStatus(reservationId, userId);
  if (PRE_DISPATCH_STATUSES.has(status.dispatchStatus)) {
    await releaseStagehandBudget(reservationId, userId).catch(() => {});
    return 'RELEASED';
  }
  if (DISPATCHED_OR_UNKNOWN_STATUSES.has(status.dispatchStatus)) {
    await markStagehandBudgetUnknown(reservationId, userId, errorCode).catch(() => {});
    return 'OUTCOME_UNKNOWN';
  }
  return status.dispatchStatus as 'SETTLED' | 'OUTCOME_UNKNOWN';
}

export async function startStagehandModelGateway(item: QueueItem): Promise<StagehandModelGateway> {
  const runId = item.autopilotRunId || item.applyRunId;
  if (!item.userId || !runId) throw new Error('STAGEHAND_MODEL_GATEWAY_BINDING_MISSING');
  const authToken = randomBytes(32).toString('base64url');
  const denied = sensitiveValues(item);
  const server = http.createServer((req, res) => {
    const remote = req.socket.remoteAddress ?? '';
    const bearer = String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remote)) return void res.writeHead(403, { 'Cache-Control': 'no-store' }).end();
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions' || !secretMatches(bearer, authToken)) return void res.writeHead(401, { 'Cache-Control': 'no-store' }).end();
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_REQUEST_BYTES) req.destroy();
      else chunks.push(chunk);
    });
    req.on('end', () => void (async () => {
      let reservationId: string | null = null;
      try {
        const serialized = Buffer.concat(chunks).toString('utf8');
        if (containsSensitive(serialized, denied)) {
          res.writeHead(422, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ error: { message: 'NEXUS_MODEL_DATA_REDUCTION_BLOCK' } }));
          return;
        }
        const body = JSON.parse(serialized) as Record<string, unknown>;
        body.model = STAGEHAND_MODEL;
        body.stream = false;
        body.max_tokens = boundedTokens(body.max_tokens);
        delete body.models;
        delete body.fallback_models;
        const maxUsd = estimateStagehandReservationUsd(Buffer.byteLength(serialized), body.max_tokens as number);
        if (maxUsd > STAGEHAND_CALL_MAX_USD) throw new Error('STAGEHAND_REQUEST_BUDGET_EXCEEDED');
        const reservation = await reserveStagehandBudget({
          runId,
          userId: item.userId!,
          maxUsd,
          idempotencyKey: `stagehand:${runId}:${randomUUID()}`,
        });
        reservationId = reservation.reservationId;
        const upstream = await api<{ success: true; upstreamStatus: number; body: Record<string, unknown> }>('/api/worker/model-gateway', {
          method: 'POST',
          timeoutMs: 100_000,
          body: JSON.stringify({
            userId: item.userId,
            runId,
            reservationId,
            kind: 'text',
            request: body,
          }),
        });
        const responseBytes = Buffer.from(JSON.stringify(upstream.body));
        if (responseBytes.length > MAX_RESPONSE_BYTES) throw new Error('MODEL_RESPONSE_TOO_LARGE');
        if (upstream.upstreamStatus >= 200 && upstream.upstreamStatus < 300) {
          const responseJson = upstream.body as { usage?: { prompt_tokens?: number; completion_tokens?: number } };
          const inputTokens = Math.max(0, Number(responseJson.usage?.prompt_tokens ?? 0));
          const outputTokens = Math.max(0, Number(responseJson.usage?.completion_tokens ?? 0));
          const actualUsd = (inputTokens * 0.09 + outputTokens * 0.18) / 1_000_000;
          await reconcileStagehandBudget({ reservationId, userId: item.userId!, actualUsd, inputTokens, outputTokens });
        } else {
          // Provider returned a non-2xx response. We do not guess the cost from
          // the HTTP text; we check the persistent dispatch status and mark the
          // outcome as unknown when a dispatch was recorded.
          await resolveUncertainStagehandOutcome(
            reservationId,
            item.userId!,
            new Error(`STAGEHAND_PROVIDER_HTTP_${upstream.upstreamStatus}`),
          ).catch(() => {});
        }
        res.writeHead(upstream.upstreamStatus, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(responseBytes);
      } catch (error) {
        // Local gateway errors or a lost response are resolved by looking up the
        // persistent dispatch status, never by parsing the error text.
        let outcome: 'RELEASED' | 'OUTCOME_UNKNOWN' | 'SETTLED' | null = null;
        if (reservationId) {
          outcome = await resolveUncertainStagehandOutcome(reservationId, item.userId!, error).catch(() => null);
        }
        const isPreDispatch = !reservationId || outcome === 'RELEASED';
        if (!res.headersSent) res.writeHead(isPreDispatch ? 402 : 502, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        if (!res.writableEnded) res.end(JSON.stringify({ error: { message: isPreDispatch ? 'NEXUS_MODEL_BUDGET_BLOCKED' : 'NEXUS_MODEL_COST_UNKNOWN' } }));
      }
    })());
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const address = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${address.port}/v1`, authToken, stop: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

export const stagehandModelGatewayInternals = { model: STAGEHAND_MODEL, containsSensitive, estimateStagehandReservationUsd };
