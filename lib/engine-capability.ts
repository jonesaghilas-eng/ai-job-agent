import crypto from 'node:crypto';
import { randomUUID } from 'node:crypto';

export const STAGEHAND_PILOT_VERSION = '2025-1';
export const SKYVERN_PILOT_VERSION = '2025-1';

export interface EngineCapability {
  jti: string;
  userId: string;
  engine: 'stagehand' | 'skyvern';
  releaseId: string;
  policyVersion: string;
  consentVersion: string;
  taskId?: string;
  attempt?: number;
  cancelEpoch?: number;
  workerId?: string;
  leaseSnapshot?: string;
  fenceSnapshot?: string;
  issuedAt: string;
  expiresAt: string;
  signature?: string;
}

export interface CapabilityContext {
  userId?: string;
  engine?: 'stagehand' | 'skyvern';
  releaseId?: string;
  policyVersion?: string;
  consentVersion?: string;
  taskId?: string;
  attempt?: number;
  cancelEpoch?: number;
  workerId?: string;
  leaseSnapshot?: string;
  fenceSnapshot?: string;
}

export type CapabilityVerificationResult =
  | { valid: true }
  | { valid: false; reason: string };

function getPrivateKey(): string {
  const key = process.env.NEXUS_CAPABILITY_PRIVATE_KEY;
  if (!key) {
    throw new Error('NEXUS_CAPABILITY_PRIVATE_KEY is not configured');
  }
  return key;
}

function getPublicKey(): string {
  const key = process.env.NEXUS_CAPABILITY_PUBLIC_KEY;
  if (!key) {
    throw new Error('NEXUS_CAPABILITY_PUBLIC_KEY is not configured');
  }
  return key;
}

function canonicalString(cap: EngineCapability | Omit<EngineCapability, 'signature'>): string {
  const keys = Object.keys(cap)
    .filter((k) => k !== 'signature')
    .sort();
  const obj: Record<string, unknown> = {};
  for (const key of keys) {
    const value = (cap as Record<string, unknown>)[key];
    if (value !== undefined) {
      obj[key] = value;
    }
  }
  return JSON.stringify(obj);
}

export function encodeCapability(cap: EngineCapability): string {
  return Buffer.from(JSON.stringify(cap), 'utf8').toString('base64url');
}

export function decodeCapability(encoded: string): EngineCapability {
  return JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as EngineCapability;
}

function sign(input: string, privateKey: string): string {
  return crypto.sign(null, Buffer.from(input, 'utf8'), privateKey).toString('hex');
}

function verify(input: string, signature: string, publicKey: string): boolean {
  return crypto.verify(null, Buffer.from(input, 'utf8'), publicKey, Buffer.from(signature, 'hex'));
}

export function issueEngineCapability(
  input: Omit<EngineCapability, 'signature' | 'jti' | 'issuedAt'>,
): EngineCapability {
  const cap: EngineCapability = {
    ...input,
    jti: randomUUID(),
    issuedAt: new Date().toISOString(),
  };
  const signature = sign(canonicalString(cap), getPrivateKey());
  return { ...cap, signature };
}

export function verifyEngineCapability(
  cap: EngineCapability,
  context?: CapabilityContext,
): CapabilityVerificationResult {
  if (!cap.signature) {
    return { valid: false, reason: 'missing signature' };
  }

  if (!cap.jti || !cap.userId || !cap.engine || !cap.releaseId || !cap.policyVersion || !cap.consentVersion || !cap.issuedAt || !cap.expiresAt) {
    return { valid: false, reason: 'missing required fields' };
  }

  const now = Date.now();
  const expires = new Date(cap.expiresAt).getTime();
  if (Number.isNaN(expires) || expires <= now) {
    return { valid: false, reason: 'expired or malformed expiry' };
  }

  const issued = new Date(cap.issuedAt).getTime();
  if (Number.isNaN(issued)) {
    return { valid: false, reason: 'malformed issuedAt' };
  }

  // Reject capabilities with an implausibly long lifetime as a fail-closed measure.
  if (expires - issued > 60 * 60 * 1000) {
    return { valid: false, reason: 'capability lifetime exceeds one hour' };
  }

  if (!verify(canonicalString(cap), cap.signature, getPublicKey())) {
    return { valid: false, reason: 'invalid signature' };
  }

  if (context) {
    const mismatches: string[] = [];
    const keys: (keyof CapabilityContext)[] = [
      'userId',
      'engine',
      'releaseId',
      'policyVersion',
      'consentVersion',
      'taskId',
      'attempt',
      'cancelEpoch',
      'workerId',
      'leaseSnapshot',
      'fenceSnapshot',
    ];
    for (const key of keys) {
      const expected = context[key];
      if (expected === undefined) continue;
      const actual = cap[key];
      if (actual !== expected) {
        mismatches.push(`${key}: expected ${String(expected)}, got ${String(actual)}`);
      }
    }
    if (mismatches.length > 0) {
      return { valid: false, reason: `context mismatch: ${mismatches.join('; ')}` };
    }
  }

  return { valid: true };
}

export function stagehandCapabilityEnabled(capability?: EngineCapability, context?: CapabilityContext): boolean {
  if (process.env.STAGEHAND_ENABLED !== 'true') return false;
  if (!capability) return false;
  if (capability.engine !== 'stagehand') return false;
  const result = verifyEngineCapability(capability, { ...context, engine: 'stagehand', policyVersion: STAGEHAND_PILOT_VERSION });
  return result.valid;
}

export function skyvernCapabilityEnabled(capability?: EngineCapability, context?: CapabilityContext): boolean {
  if (process.env.SKYVERN_ENABLED !== 'true') return false;
  if (!capability) return false;
  if (capability.engine !== 'skyvern') return false;
  const result = verifyEngineCapability(capability, { ...context, engine: 'skyvern', policyVersion: SKYVERN_PILOT_VERSION });
  return result.valid;
}

function keyMaterialLooksValid(): boolean {
  const privatePem = process.env.NEXUS_CAPABILITY_PRIVATE_KEY;
  const publicPem = process.env.NEXUS_CAPABILITY_PUBLIC_KEY;
  if (privatePem) {
    try {
      crypto.createPrivateKey(privatePem);
      return true;
    } catch {
      return false;
    }
  }
  if (publicPem) {
    try {
      crypto.createPublicKey(publicPem);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

function canRequestEngineCapability(): boolean {
  // Control plane readiness: a valid capability can be issued if the private
  // key is configured. Worker readiness: a capability can be requested and
  // verified if the public key and control plane URL are configured.
  // No environment runtime capability (NEXUS_*_CAPABILITY) is accepted as
  // authority; only the signing/verification key material is consulted.
  if (!process.env.NEXUS_CAPABILITY_PRIVATE_KEY && !process.env.NEXUS_CAPABILITY_PUBLIC_KEY) {
    return false;
  }
  if (!keyMaterialLooksValid()) return false;
  if (process.env.NEXUS_CAPABILITY_PRIVATE_KEY) return true;
  return Boolean(process.env.NEXUS_CAPABILITY_PUBLIC_KEY && process.env.APP_URL);
}

/**
 * Fail-closed runtime readiness check. A packaged or local runtime only reports
 * an engine as ready when the hard STAGEHAND_ENABLED/SKYVERN_ENABLED switch is
 * on and the capability infrastructure is configured so the control plane can
 * issue (private key) or the worker can request and verify (public key + URL)
 * a runtime capability.
 */
export function stagehandRuntimeEnabled(): boolean {
  return process.env.STAGEHAND_ENABLED === 'true' && canRequestEngineCapability();
}

export function skyvernRuntimeEnabled(): boolean {
  return process.env.SKYVERN_ENABLED === 'true' && canRequestEngineCapability();
}
