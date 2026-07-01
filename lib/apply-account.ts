import type { User } from '@prisma/client';
import { randomBytes } from 'node:crypto';
import { prisma } from './db';
import { decryptSecret, encryptSecret, maskSecret } from './crypto';
import { parsePreferences, sanitizePreferences } from './preferences';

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

function generatedPassword(): string {
  return `Nexus-${randomBytes(12).toString('base64url')}-26!`;
}

export async function ensureApplyAccountCredentials(user: Pick<User, 'id' | 'email' | 'gmail_email' | 'preferences_json'>): Promise<{
  email: string | null;
  password: string | null;
  generatedPassword: boolean;
  autoCreate: boolean;
}> {
  const current = parsePreferences(user.preferences_json);
  const email = current.apply_account_email || user.gmail_email || user.email || null;
  let password = await getApplyAccountPassword(user.id);
  let generated = false;

  if (!password) {
    password = generatedPassword();
    generated = true;
    await prisma.apiKey.create({
      data: {
        user_id: user.id,
        provider: APPLY_ACCOUNT_PASSWORD_PROVIDER,
        label: 'Apply account password',
        ciphertext: encryptSecret(password),
        masked: maskSecret(password),
        is_active: true,
      },
    });
  }

  const nextPrefs = sanitizePreferences({
    ...current,
    apply_account_email: email ?? current.apply_account_email,
    apply_account_auto_create: true,
  }, current);
  if (JSON.stringify(nextPrefs) !== JSON.stringify(current)) {
    await prisma.user.update({
      where: { id: user.id },
      data: { preferences_json: JSON.stringify(nextPrefs) },
    });
  }

  return { email, password, generatedPassword: generated, autoCreate: nextPrefs.apply_account_auto_create };
}
