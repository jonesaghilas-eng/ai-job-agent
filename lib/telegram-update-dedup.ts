import crypto from 'node:crypto';
import type { TelegramUpdate } from '@/lib/telegram-update-handler';
import { handleTelegramUpdate } from '@/lib/telegram-update-handler';
import { prisma } from '@/lib/db';
import { runAsOperator } from '@/lib/tenant';

const OWNER = 'telegram-bot';

/** Exactly-once processing boundary shared by webhook and local long polling. */
export async function handleTelegramUpdateDurably(update: TelegramUpdate): Promise<{ processed: boolean }> {
  return runAsOperator(async () => {
    const updateId = String(update.update_id);
    const payloadHash = crypto.createHash('sha256').update(JSON.stringify(update)).digest('hex');
    const existing = await prisma.telegramUpdate.findUnique({
      where: { user_id_update_id: { user_id: OWNER, update_id: updateId } },
    });
    if (existing?.status === 'PROCESSED') return { processed: false };
    const row = existing
      ? await prisma.telegramUpdate.update({ where: { id: existing.id }, data: { status: 'RECEIVED', last_error: null, payload_hash: payloadHash } })
      : await prisma.telegramUpdate.create({ data: { user_id: OWNER, update_id: updateId, payload_hash: payloadHash } });
    try {
      await handleTelegramUpdate(update);
      await prisma.telegramUpdate.update({ where: { id: row.id }, data: { status: 'PROCESSED', processed_at: new Date(), last_error: null } });
      return { processed: true };
    } catch (error) {
      await prisma.telegramUpdate.update({
        where: { id: row.id },
        data: { status: 'FAILED', last_error: error instanceof Error ? error.message : String(error) },
      });
      throw error;
    }
  });
}
