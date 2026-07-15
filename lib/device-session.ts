import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

export const DEVICE_COOKIE = 'nexus_device';
export const DEVICE_SESSION_DAYS = 30;

export type DeviceSession = {
  v: 2;
  sub: string;
  pairingId: string;
  /** Random session identifier. Only its domain-separated hash is stored. */
  sid: string;
  exp: number;
};

function secret(): string {
  const value = process.env.NEXUS_SESSION_SECRET?.trim();
  if (!value || value.length < 32) throw new Error('NEXUS_SESSION_SECRET is required for device sessions');
  return value;
}

function signature(payload: string): string {
  return createHmac('sha256', secret()).update(`nexus-device-session-v2.${payload}`).digest('base64url');
}

export function hashDeviceSessionId(sid: string): string {
  return createHash('sha256').update(`nexus-device-session-v2:${sid}`).digest('hex');
}

export function signDeviceSession(session: DeviceSession): string {
  const payload = Buffer.from(JSON.stringify(session)).toString('base64url');
  return `${payload}.${signature(payload)}`;
}

export function verifyDeviceSession(value: string | undefined | null): DeviceSession | null {
  if (!value) return null;
  const [payload, provided, extra] = value.split('.');
  if (!payload || !provided || extra) return null;
  try {
    const expected = signature(payload);
    const expectedBytes = Buffer.from(expected);
    const providedBytes = Buffer.from(provided);
    if (expectedBytes.length !== providedBytes.length || !timingSafeEqual(expectedBytes, providedBytes)) return null;
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Partial<DeviceSession>;
    const latestAllowedExpiry = Date.now() + (DEVICE_SESSION_DAYS + 1) * 24 * 60 * 60_000;
    if (
      parsed.v !== 2
      || typeof parsed.sub !== 'string'
      || parsed.sub.length < 1
      || parsed.sub.length > 128
      || typeof parsed.pairingId !== 'string'
      || parsed.pairingId.length < 1
      || parsed.pairingId.length > 128
      || typeof parsed.sid !== 'string'
      || !/^[A-Za-z0-9_-]{40,128}$/.test(parsed.sid)
      || !Number.isSafeInteger(parsed.exp)
      || parsed.exp! <= Date.now()
      || parsed.exp! > latestAllowedExpiry
    ) return null;
    return {
      v: 2,
      sub: parsed.sub,
      pairingId: parsed.pairingId,
      sid: parsed.sid,
      exp: parsed.exp!,
    };
  } catch {
    return null;
  }
}

