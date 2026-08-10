import http from 'node:http';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { api } from './api-client.js';
import {
  getDispatchStatus,
  markVisionBudgetUnknown,
  reconcileVisionBudget,
  releaseVisionBudget,
  reserveVisionBudget,
  VISION_MAX_USD,
} from './budget.js';

const VISION_MODEL = 'qwen/qwen3-vl-8b-instruct';
// Every byte is conservatively treated as prompt content when reserving. This
// deliberately rejects giant screenshot payloads instead of allowing an
// unbounded vision bill.
const MAX_REQUEST_BYTES = 12 * 1024;
const MAX_RESPONSE_BYTES = 12 * 1024 * 1024;
const MAX_CALLS = 2;
const MAX_OUTPUT_TOKENS = 128;

export type SkyvernModelGateway = {
  url: string;
  authToken: string;
  stop: () => Promise<void>;
};

function secretMatches(actual: string, expected: string): boolean {
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function containsDeniedValue(serialized: string, deniedValues: string[]): boolean {
  const haystack = serialized.toLocaleLowerCase('sv-SE');
  return deniedValues.some((value) => {
    const needle = value.trim().toLocaleLowerCase('sv-SE');
    return needle.length >= 4 && haystack.includes(needle);
  });
}

const PRE_DISPATCH_STATUSES = new Set(['NOT_DISPATCHED', 'RESERVED', 'BLOCKED']);
const DISPATCHED_OR_UNKNOWN_STATUSES = new Set(['DISPATCHED', 'OUTCOME_UNKNOWN', 'UNKNOWN_COST']);

async function resolveUncertainVisionOutcome(
  reservationId: string,
  userId: string,
  error: unknown,
): Promise<'RELEASED' | 'OUTCOME_UNKNOWN' | 'SETTLED'> {
  const errorCode = error instanceof Error ? error.message : 'SKYVERN_PROVIDER_RESULT_UNKNOWN';
  const status = await getDispatchStatus(reservationId, userId);
  if (PRE_DISPATCH_STATUSES.has(status.dispatchStatus)) {
    await releaseVisionBudget(reservationId, userId).catch(() => {});
    return 'RELEASED';
  }
  if (DISPATCHED_OR_UNKNOWN_STATUSES.has(status.dispatchStatus)) {
    await markVisionBudgetUnknown(reservationId, userId, errorCode).catch(() => {});
    return 'OUTCOME_UNKNOWN';
  }
  return status.dispatchStatus as 'SETTLED' | 'OUTCOME_UNKNOWN';
}

/**
 * Loopback OpenAI-compatible proxy. The real OpenRouter key remains in the
 * trusted worker and is never placed in Skyvern's env, config or database.
 */
export async function startSkyvernModelGateway(args: {
  userId: string;
  runId: string;
  deniedValues: string[];
}): Promise<SkyvernModelGateway> {
  if (!args.userId || !args.runId) throw new Error('SKYVERN_MODEL_GATEWAY_BINDING_MISSING');
  const authToken = randomBytes(32).toString('base64url');
  const deniedValues = [...new Set(args.deniedValues.filter(Boolean))].slice(0, 200);
  let callsStarted = 0;

  const reserveForRequest = async (serialized: string) => {
    if (callsStarted >= MAX_CALLS) throw new Error('SKYVERN_MODEL_CALL_CAP_REACHED');
    const body = JSON.parse(serialized) as Record<string, unknown>;
    const rawTokens = typeof body.max_tokens === 'number' ? body.max_tokens : Number(body.max_tokens);
    const maxTokens = Number.isFinite(rawTokens) ? Math.min(MAX_OUTPUT_TOKENS, Math.max(1, Math.floor(rawTokens))) : MAX_OUTPUT_TOKENS;
    const inputTokens = Math.ceil(Buffer.byteLength(serialized) / 3);
    const estimated = ((inputTokens * 0.5) + (maxTokens * 1.5)) / 1_000_000;
    const maxUsd = Math.max(0.000001, Math.ceil(estimated * 1.25 * 1_000_000) / 1_000_000);
    if (maxUsd > VISION_MAX_USD) throw new Error('SKYVERN_MODEL_REQUEST_BUDGET_EXCEEDED');
    const reservation = await reserveVisionBudget({
      runId: args.runId,
      userId: args.userId,
      maxUsd,
      idempotencyKey: `skyvern:${args.runId}:${randomUUID()}`,
    });
    callsStarted += 1;
    body.model = VISION_MODEL;
    body.stream = false;
    body.max_tokens = maxTokens;
    delete body.models;
    delete body.fallback_models;
    return { body, reservationId: reservation.reservationId };
  };
  const server = http.createServer((req, res) => {
    const remote = req.socket.remoteAddress ?? '';
    const bearer = String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
    if (remote !== '127.0.0.1' && remote !== '::1' && remote !== '::ffff:127.0.0.1') {
      res.writeHead(403, { 'Cache-Control': 'no-store' }).end();
      return;
    }
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions' || !secretMatches(bearer, authToken)) {
      res.writeHead(401, { 'Cache-Control': 'no-store' }).end();
      return;
    }
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_REQUEST_BYTES) req.destroy();
      else chunks.push(chunk);
    });
    req.on('end', () => {
      void (async () => {
        let reservationId: string | null = null;
        try {
          const serialized = Buffer.concat(chunks).toString('utf8');
          if (containsDeniedValue(serialized, deniedValues)) {
            res.writeHead(422, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify({ error: { message: 'NEXUS_MODEL_DATA_REDUCTION_BLOCK' } }));
            return;
          }
          const reserved = await reserveForRequest(serialized);
          reservationId = reserved.reservationId;
          const upstream = await api<{ success: true; upstreamStatus: number; body: Record<string, unknown> }>('/api/worker/model-gateway', {
            method: 'POST',
            timeoutMs: 130_000,
            body: JSON.stringify({
              userId: args.userId,
              runId: args.runId,
              reservationId: reserved.reservationId,
              kind: 'vision',
              request: reserved.body,
            }),
          });
          const responseBody = Buffer.from(JSON.stringify(upstream.body));
          if (responseBody.length > MAX_RESPONSE_BYTES) throw new Error('MODEL_RESPONSE_TOO_LARGE');
          if (upstream.upstreamStatus < 200 || upstream.upstreamStatus >= 300) {
            // Provider returned a non-2xx response. Check the persistent dispatch
            // status instead of guessing from the HTTP text.
            await resolveUncertainVisionOutcome(
              reserved.reservationId,
              args.userId,
              new Error(`SKYVERN_PROVIDER_HTTP_${upstream.upstreamStatus}`),
            );
            throw new Error(`SKYVERN_PROVIDER_HTTP_${upstream.upstreamStatus}`);
          }
          const usage = upstream.body.usage as { prompt_tokens?: unknown; completion_tokens?: unknown } | undefined;
          const inputTokens = Number(usage?.prompt_tokens ?? 0);
          const outputTokens = Number(usage?.completion_tokens ?? 0);
          if (!Number.isFinite(inputTokens) || !Number.isFinite(outputTokens) || inputTokens < 0 || outputTokens < 0) {
            await resolveUncertainVisionOutcome(reserved.reservationId, args.userId, new Error('SKYVERN_PROVIDER_USAGE_MISSING'));
            throw new Error('SKYVERN_PROVIDER_USAGE_MISSING');
          }
          await reconcileVisionBudget({
            reservationId: reserved.reservationId,
            userId: args.userId,
            actualUsd: (inputTokens * 0.5 + outputTokens * 1.5) / 1_000_000,
            inputTokens,
            outputTokens,
          });
          res.writeHead(upstream.upstreamStatus, {
            'Content-Type': 'application/json',
            'Cache-Control': 'no-store',
          });
          res.end(responseBody);
        } catch (error) {
          // Local gateway errors or a lost response are resolved by looking up
          // the persistent dispatch status, never by parsing the error text.
          let outcome: 'RELEASED' | 'OUTCOME_UNKNOWN' | 'SETTLED' | null = null;
          if (reservationId) {
            outcome = await resolveUncertainVisionOutcome(reservationId, args.userId, error).catch(() => null);
          }
          const isPreDispatch = !reservationId || outcome === 'RELEASED';
          if (!res.headersSent) res.writeHead(isPreDispatch ? 402 : 502, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          if (!res.writableEnded) res.end(JSON.stringify({ error: { message: isPreDispatch ? 'NEXUS_MODEL_BUDGET_BLOCKED' : 'NEXUS_MODEL_GATEWAY_FAILED' } }));
        }
      })();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}/v1`,
    authToken,
    stop: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

export const skyvernModelGatewayInternals = {
  containsDeniedValue,
  model: VISION_MODEL,
};
