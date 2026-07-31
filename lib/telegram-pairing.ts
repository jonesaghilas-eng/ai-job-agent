/**
 * Nexus beta: Cryptographic Telegram pairing
 *
 * Generates pairing codes with TTL, unique profile binding, and signed
 * correlation to profile, job, task, and waitpoint.
 *
 * OTP and magic links remain ephemeral with TTL.
 */
import { createHash, randomBytes, createHmac, timingSafeEqual } from 'node:crypto';
import { prisma } from './db';

const PAIRING_CODE_LENGTH = 8; // 8-character alphanumeric code
const PAIRING_TTL_MS = 15 * 60 * 1000; // 15 minutes
const OTP_TTL_MS = 5 * 60 * 1000; // 5 minutes

// ── Pairing code generation ──────────────────────────────────────────────

function generateAlphanumeric(length: number): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // No 0/O, 1/I/l
  const bytes = randomBytes(length);
  let result = '';
  for (let i = 0; i < length; i++) {
    result += chars[bytes[i] % chars.length];
  }
  return result;
}

export function generatePairingCode(): string {
  return generateAlphanumeric(PAIRING_CODE_LENGTH);
}

export function generateOtp(): string {
  return generateAlphanumeric(6);
}

// ── Correlation signing ──────────────────────────────────────────────────

export function signCorrelation(
  secret: string,
  data: { userId: string; profileId?: string; jobId?: string; taskId?: string; waitpointId?: string },
): string {
  const payload = [
    data.userId,
    data.profileId ?? '',
    data.jobId ?? '',
    data.taskId ?? '',
    data.waitpointId ?? '',
  ].join(':');

  return createHmac('sha256', secret)
    .update(payload)
    .digest('hex');
}

export function verifyCorrelation(
  secret: string,
  data: { userId: string; profileId?: string; jobId?: string; taskId?: string; waitpointId?: string },
  signature: string,
): boolean {
  const expected = signCorrelation(secret, data);
  const expectedBytes = Buffer.from(expected);
  const providedBytes = Buffer.from(signature);
  return expectedBytes.length === providedBytes.length && timingSafeEqual(expectedBytes, providedBytes);
}

// ── Pairing management ───────────────────────────────────────────────────

export async function createTelegramPairing(args: {
  userId: string;
  deviceName?: string;
  correlationData?: { profileId?: string; jobId?: string; taskId?: string; waitpointId?: string };
}): Promise<{ status: 'ACTIVE' | 'PENDING'; pairingCode: string | null; expiresAt: Date }> {
  // Check for existing active pairing
  const existing = await prisma.telegramBinding.findFirst({
    where: { user_id: args.userId, status: 'ACTIVE' },
  });

  if (existing) {
    return { status: 'ACTIVE', pairingCode: null, expiresAt: existing.expires_at };
  }

  // Revoke any pending pairings
  await prisma.telegramBinding.updateMany({
    where: { user_id: args.userId, status: 'PENDING' },
    data: { status: 'REVOKED' },
  });

  const pairingSecret = process.env.NEXUS_SESSION_SECRET?.trim() ?? '';
  if (args.correlationData && pairingSecret.length < 32) throw new Error('NEXUS_SESSION_SECRET_REQUIRED');
  const correlationKey = args.correlationData
    ? signCorrelation(pairingSecret, { userId: args.userId, ...args.correlationData })
    : null;

  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      const binding = await prisma.telegramBinding.create({
        data: {
          user_id: args.userId,
          pairing_code: generatePairingCode(),
          status: 'PENDING',
          device_name: args.deviceName ?? null,
          correlation_key: correlationKey,
          expires_at: new Date(Date.now() + PAIRING_TTL_MS),
        },
      });
      return { status: 'PENDING', pairingCode: binding.pairing_code, expiresAt: binding.expires_at };
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
      if (code !== 'P2002' || attempt === 4) throw error;
    }
  }
  throw new Error('TELEGRAM_PAIRING_CODE_UNAVAILABLE');
}

export async function activateTelegramPairing(
  pairingCode: string,
  chatId: string,
): Promise<{ success: boolean; userId?: string; error?: string }> {
  const binding = await prisma.telegramBinding.findUnique({
    where: { pairing_code: pairingCode },
  });

  if (!binding) {
    return { success: false, error: 'Invalid pairing code' };
  }

  if (binding.status === 'ACTIVE') {
    return { success: false, error: 'Pairing code already used' };
  }

  if (binding.status === 'REVOKED' || binding.status === 'EXPIRED') {
    return { success: false, error: 'Pairing code is no longer valid' };
  }

  if (new Date() > binding.expires_at) {
    await prisma.telegramBinding.update({
      where: { id: binding.id },
      data: { status: 'EXPIRED' },
    });
    return { success: false, error: 'Pairing code expired' };
  }

  // Check that no other user has this chat_id active
  const existingChat = await prisma.telegramBinding.findFirst({
    where: { chat_id: chatId, status: 'ACTIVE', user_id: { not: binding.user_id } },
  });

  if (existingChat) {
    return { success: false, error: 'This Telegram account is already linked to another profile' };
  }

  // Activate the pairing
  await prisma.telegramBinding.update({
    where: { id: binding.id },
    data: {
      status: 'ACTIVE',
      chat_id: chatId,
      activated_at: new Date(),
      last_seen_at: new Date(),
    },
  });

  // Create or update IntegrationConnection
  await prisma.integrationConnection.upsert({
    where: {
      user_id_kind_external_sub: {
        user_id: binding.user_id,
        kind: 'TELEGRAM',
        external_sub: chatId,
      },
    },
    create: {
      user_id: binding.user_id,
      kind: 'TELEGRAM',
      provider: 'telegram',
      external_sub: chatId,
      status: 'HEALTHY',
      scopes: 'messages',
      metadata: { activated_at: new Date().toISOString() },
      last_health_check_at: new Date(),
    },
    update: {
      status: 'HEALTHY',
      last_health_check_at: new Date(),
    },
  });

  return { success: true, userId: binding.user_id };
}

export async function revokeTelegramPairing(userId: string): Promise<void> {
  await prisma.telegramBinding.updateMany({
    where: { user_id: userId, status: { in: ['ACTIVE', 'PENDING'] } },
    data: { status: 'REVOKED' },
  });

  await prisma.integrationConnection.updateMany({
    where: { user_id: userId, kind: 'TELEGRAM' },
    data: { status: 'REVOKED' },
  });
}

/** Resolve the only active Telegram destination for this tenant.
 *
 * Worker notifications must never use the legacy preferences blob: that value
 * was neither unique nor profile-bound and could route a message to the wrong
 * applicant. TelegramBinding has both the tenant key and a unique chat_id.
 */
export async function getActiveTelegramChatId(userId: string): Promise<string | null> {
  const binding = await prisma.telegramBinding.findFirst({
    where: { user_id: userId, status: 'ACTIVE', chat_id: { not: null } },
    orderBy: { activated_at: 'desc' },
    select: { chat_id: true },
  });
  return binding?.chat_id ?? null;
}

// ── OTP management ───────────────────────────────────────────────────────

export async function createOtp(args: {
  userId: string;
  purpose: string;
  ttlMs?: number;
}): Promise<{ otp: string; expiresAt: Date }> {
  const otp = generateOtp();
  const expiresAt = new Date(Date.now() + (args.ttlMs ?? OTP_TTL_MS));

  // Store OTP hash in CandidateFact with TTL
  const otpHash = createHash('sha256').update(`${otp}:${args.userId}:${args.purpose}`).digest('hex');

  await prisma.candidateFact.upsert({
    where: { user_id_key: { user_id: args.userId, key: `otp:${args.purpose}` } },
    create: {
      user_id: args.userId,
      key: `otp:${args.purpose}`,
      value: { hash: otpHash, expiresAt: expiresAt.toISOString() },
      source: 'system',
      verified: false,
      confidence: 1.0,
      sensitivity: 'SENSITIVE',
    },
    update: {
      value: { hash: otpHash, expiresAt: expiresAt.toISOString() },
    },
  });

  return { otp, expiresAt };
}

export async function verifyOtp(
  userId: string,
  purpose: string,
  otp: string,
): Promise<boolean> {
  const fact = await prisma.candidateFact.findUnique({
    where: { user_id_key: { user_id: userId, key: `otp:${purpose}` } },
  });

  if (!fact) return false;

  const value = fact.value as { hash: string; expiresAt: string };
  if (new Date() > new Date(value.expiresAt)) {
    // Clean up expired OTP
    await prisma.candidateFact.delete({
      where: { user_id_key: { user_id: userId, key: `otp:${purpose}` } },
    }).catch(() => {});
    return false;
  }

  const expectedHash = createHash('sha256').update(`${otp}:${userId}:${purpose}`).digest('hex');
  if (value.hash !== expectedHash) return false;

  // OTP is single-use — delete after verification
  await prisma.candidateFact.delete({
    where: { user_id_key: { user_id: userId, key: `otp:${purpose}` } },
  }).catch(() => {});

  return true;
}
