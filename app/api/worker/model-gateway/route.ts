import { NextResponse } from 'next/server';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { readKeychainSecret } from '@/lib/keychain';
import { MODEL_LOCK } from '@/lib/model-lock';
import {
  OPENROUTER_CONSENT_VERSION,
  OPENROUTER_KEYCHAIN_SERVICE,
  openRouterKeychainAccount,
  openRouterKeychainRef,
} from '@/lib/openrouter';
import { parsePreferences } from '@/lib/preferences';
import { runAsOperator } from '@/lib/tenant';
import { maxPriceFor, recordModelDispatch, markModelOutcomeUnknown, releaseBudget } from '@/lib/budget';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const requestSchema = z.object({
  userId: z.string().min(1).max(160),
  runId: z.string().min(1).max(160),
  reservationId: z.string().min(1).max(160),
  kind: z.enum(['text', 'vision']),
  request: z.record(z.string(), z.unknown()),
});

const MAX_TEXT_REQUEST_BYTES = 256 * 1024;
const MAX_VISION_REQUEST_BYTES = 2 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const DISALLOWED_REQUEST_FIELDS = new Set([
  'models', 'fallback_models', 'provider', 'plugins', 'plugin_ids',
  'web_search_options', 'transforms', 'route', 'stream_options',
  'reasoning', 'user', 'metadata', 'extra_body', 'parallel_tool_calls',
  'tools', 'tool_choice', 'functions', 'function_call',
]);
const ALLOWED_REQUEST_FIELDS = new Set(['model', 'messages', 'stream', 'max_tokens', 'temperature', 'top_p', 'response_format', 'stop']);

function finiteBounded(value: unknown, fallback: number, min: number, max: number): number {
  const numeric = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.min(max, Math.max(min, numeric));
}

export function sanitizeModelRequest(kind: 'text' | 'vision', request: Record<string, unknown>): Record<string, unknown> | null {
  if (!Array.isArray(request.messages) || request.messages.length === 0 || request.messages.length > 40) return null;
  if (Object.keys(request).some((key) => DISALLOWED_REQUEST_FIELDS.has(key) || !ALLOWED_REQUEST_FIELDS.has(key))) return null;
  const serialized = JSON.stringify(request);
  const maxBytes = kind === 'vision' ? MAX_VISION_REQUEST_BYTES : MAX_TEXT_REQUEST_BYTES;
  if (Buffer.byteLength(serialized) > maxBytes) return null;
  if (kind === 'text' && /"(?:image_url|input_image)"\s*:/i.test(serialized)) return null;
  const maxTokens = Math.floor(finiteBounded(request.max_tokens, kind === 'vision' ? 256 : 512, 1, kind === 'vision' ? 512 : 512));
  const model = kind === 'vision' ? MODEL_LOCK.VISION : MODEL_LOCK.TEXT;
  const output: Record<string, unknown> = {
    model,
    messages: request.messages,
    stream: false,
    max_tokens: maxTokens,
    // Provider selection is owned by Nexus; OpenRouter may not fall back or
    // send the redacted request to a non-ZDR provider.
    provider: { allow_fallbacks: false, data_collection: 'deny', zdr: true, max_price: maxPriceFor(model) },
    // Disable hidden reasoning for Flash so output tokens are spent on the
    // actual response instead of invisible chain-of-thought.  Keep the request
    // schema clean: include the object explicitly and set `exclude: true` so
    // the response does not carry reasoning content back to the worker.
    reasoning: { effort: 'none', exclude: true },
  };
  if (typeof request.temperature !== 'undefined') output.temperature = finiteBounded(request.temperature, 0, 0, 1);
  if (typeof request.top_p !== 'undefined') output.top_p = finiteBounded(request.top_p, 1, 0, 1);
  if (typeof request.stop !== 'undefined') {
    if (!(typeof request.stop === 'string' || (Array.isArray(request.stop) && request.stop.every((v) => typeof v === 'string' && v.length <= 128)))) return null;
    output.stop = request.stop;
  }
  if (typeof request.response_format !== 'undefined') {
    if (!request.response_format || typeof request.response_format !== 'object' || Array.isArray(request.response_format)) return null;
    output.response_format = request.response_format;
  }
  return output;
}

export async function POST(request: Request) {
  const unauthorized = checkWorkerAuth(request);
  if (unauthorized) return unauthorized;
  const parsed = requestSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ success: false, error: 'INVALID_MODEL_GATEWAY_REQUEST' }, { status: 400 });
  const input = parsed.data;
  const expectedModel = input.kind === 'vision' ? MODEL_LOCK.VISION : MODEL_LOCK.TEXT;

  const authorization = await runAsOperator(async () => {
    const [user, keyMetadata, reservation, autopilotRun, applyRun] = await Promise.all([
      prisma.user.findUnique({ where: { id: input.userId } }),
      prisma.apiKey.findFirst({
        where: {
          user_id: input.userId,
          provider: 'openrouter',
          is_active: true,
          ciphertext: openRouterKeychainRef(input.userId),
        },
      }),
      prisma.budgetReservation.findFirst({
        where: {
          id: input.reservationId,
          user_id: input.userId,
          run_id: input.runId,
          status: 'RESERVED',
          model: expectedModel,
          expires_at: { gt: new Date() },
        },
      }),
      prisma.autopilotRun.count({ where: { id: input.runId, user_id: input.userId } }),
      prisma.applyRun.count({ where: { id: input.runId, user_id: input.userId } }),
    ]);
    return { user, keyMetadata, reservation, runOwned: autopilotRun + applyRun > 0 };
  });
  if (!authorization.user || authorization.user.is_quarantined || !authorization.runOwned || !authorization.reservation) {
    await releaseBudget(input.reservationId).catch(() => {});
    return NextResponse.json({ success: false, error: 'MODEL_GATEWAY_BINDING_DENIED' }, { status: 403 });
  }
  const prefs = parsePreferences(authorization.user.preferences_json);
  if (prefs.external_model_consent_version !== OPENROUTER_CONSENT_VERSION || !authorization.keyMetadata) {
    await releaseBudget(input.reservationId).catch(() => {});
    return NextResponse.json({ success: false, error: 'MODEL_GATEWAY_CONSENT_REQUIRED' }, { status: 409 });
  }
  const apiKey = await readKeychainSecret(OPENROUTER_KEYCHAIN_SERVICE, openRouterKeychainAccount(input.userId));
  if (!apiKey) {
    await releaseBudget(input.reservationId).catch(() => {});
    return NextResponse.json({ success: false, error: 'MODEL_KEYCHAIN_CREDENTIAL_MISSING' }, { status: 409 });
  }

  const upstreamRequest = sanitizeModelRequest(input.kind, input.request);
  if (!upstreamRequest) {
    await releaseBudget(input.reservationId).catch(() => {});
    return NextResponse.json({ success: false, error: 'MODEL_REQUEST_POLICY_DENIED' }, { status: 422 });
  }

  // All local pre-dispatch checks passed. Register the dispatch now, immediately
  // before the actual OpenRouter fetch, so any failure after this point is
  // treated as a dispatched (not local) failure.
  let dispatchRecorded = false;
  try {
    await recordModelDispatch({ reservationId: input.reservationId });
    dispatchRecorded = true;
  } catch (error) {
    await markModelOutcomeUnknown(input.reservationId, error);
    return NextResponse.json({ success: false, error: 'MODEL_DISPATCH_REGISTRATION_FAILED' }, { status: 500 });
  }

  try {
    const upstream = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      signal: AbortSignal.timeout(input.kind === 'vision' ? 120_000 : 90_000),
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'HTTP-Referer': 'https://nexus.local',
        'X-Title': 'Nexus Job Agent',
      },
      body: JSON.stringify(upstreamRequest),
    });
    const responseBytes = Buffer.from(await upstream.arrayBuffer());
    if (responseBytes.length > MAX_RESPONSE_BYTES) throw new Error('MODEL_RESPONSE_TOO_LARGE');
    const body = JSON.parse(responseBytes.toString('utf8')) as Record<string, unknown>;
    if (upstream.ok && typeof body.model === 'string' && body.model !== expectedModel) {
      await markModelOutcomeUnknown(input.reservationId, new Error('MODEL_PROVIDER_ROUTE_MISMATCH'));
      return NextResponse.json({ success: false, error: 'MODEL_PROVIDER_ROUTE_MISMATCH' }, { status: 502 });
    }
    return NextResponse.json({ success: true, upstreamStatus: upstream.status, body });
  } catch (error) {
    if (dispatchRecorded) {
      await markModelOutcomeUnknown(input.reservationId, error);
    } else {
      await releaseBudget(input.reservationId).catch(() => {});
    }
    return NextResponse.json({ success: false, error: 'MODEL_PROVIDER_RESULT_UNKNOWN' }, { status: 502 });
  }
}
