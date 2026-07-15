import http from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { AddressInfo } from 'node:net';

const OPENROUTER_BASE = 'https://openrouter.ai/api/v1';
const VISION_MODEL = 'qwen/qwen3-vl-8b-instruct';
const MAX_REQUEST_BYTES = 12 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 12 * 1024 * 1024;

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

/**
 * Loopback OpenAI-compatible proxy. The real OpenRouter key remains in the
 * trusted worker and is never placed in Skyvern's env, config or database.
 */
export async function startSkyvernModelGateway(args: {
  openRouterApiKey: string;
  deniedValues: string[];
}): Promise<SkyvernModelGateway> {
  if (!args.openRouterApiKey.trim()) throw new Error('OPENROUTER_KEY_MISSING');
  const authToken = randomBytes(32).toString('base64url');
  const deniedValues = [...new Set([...args.deniedValues, args.openRouterApiKey].filter(Boolean))].slice(0, 200);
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
        try {
          const serialized = Buffer.concat(chunks).toString('utf8');
          if (containsDeniedValue(serialized, deniedValues)) {
            res.writeHead(422, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify({ error: { message: 'NEXUS_MODEL_DATA_REDUCTION_BLOCK' } }));
            return;
          }
          const body = JSON.parse(serialized) as Record<string, unknown>;
          body.model = VISION_MODEL;
          body.stream = false;
          delete body.models;
          delete body.fallback_models;
          const upstream = await fetch(`${OPENROUTER_BASE}/chat/completions`, {
            method: 'POST',
            signal: AbortSignal.timeout(120_000),
            headers: {
              Authorization: `Bearer ${args.openRouterApiKey}`,
              'Content-Type': 'application/json',
              'HTTP-Referer': 'https://nexus.local',
              'X-Title': 'Nexus Job Agent',
            },
            body: JSON.stringify(body),
          });
          const responseBody = Buffer.from(await upstream.arrayBuffer());
          if (responseBody.length > MAX_RESPONSE_BYTES) throw new Error('MODEL_RESPONSE_TOO_LARGE');
          res.writeHead(upstream.status, {
            'Content-Type': upstream.headers.get('content-type') ?? 'application/json',
            'Cache-Control': 'no-store',
          });
          res.end(responseBody);
        } catch {
          if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          if (!res.writableEnded) res.end(JSON.stringify({ error: { message: 'NEXUS_MODEL_GATEWAY_FAILED' } }));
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
