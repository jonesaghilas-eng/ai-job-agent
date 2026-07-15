import { prisma } from './db';
import { hashDeviceSessionId, type DeviceSession } from './device-session';
import { runAsOperator } from './tenant';

export type ActiveDeviceSession = {
  pairingId: string;
  userId: string;
  lastSeenAt: Date | null;
};

/** Database-backed validation makes revocation effective on the next request. */
export async function findActiveDeviceSession(session: DeviceSession): Promise<ActiveDeviceSession | null> {
  const pairing = await runAsOperator(() => prisma.devicePairing.findFirst({
    where: {
      id: session.pairingId,
      user_id: session.sub,
      token_hash: hashDeviceSessionId(session.sid),
      status: 'ACTIVE',
      revoked_at: null,
      expires_at: { gt: new Date() },
    },
    select: { id: true, user_id: true, last_seen_at: true },
  }));
  if (!pairing) return null;
  return { pairingId: pairing.id, userId: pairing.user_id, lastSeenAt: pairing.last_seen_at };
}

export async function touchActiveDeviceSession(session: ActiveDeviceSession): Promise<void> {
  if (session.lastSeenAt && Date.now() - session.lastSeenAt.getTime() <= 5 * 60_000) return;
  await runAsOperator(async () => {
    await prisma.devicePairing.updateMany({
      where: {
        id: session.pairingId,
        user_id: session.userId,
        status: 'ACTIVE',
        revoked_at: null,
      },
      data: { last_seen_at: new Date() },
    });
  });
}

