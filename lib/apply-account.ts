import { prisma } from './db';
import { decryptSecret } from './crypto';

export const APPLY_ACCOUNT_PASSWORD_PROVIDER = 'apply_account_password';

export async function getApplyAccountPassword(userId: string): Promise<string | null> {
  const key = await prisma.apiKey.findFirst({
    where: { user_id: userId, provider: APPLY_ACCOUNT_PASSWORD_PROVIDER, is_active: true },
    orderBy: { created_at: 'desc' },
    select: { ciphertext: true },
  });
  if (!key) return null;
  return decryptSecret(key.ciphertext);
}

