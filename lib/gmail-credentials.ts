import type { User } from '@prisma/client';
import { prisma } from './db';
import { decryptSecret } from './crypto';
import { deleteKeychainSecret, readKeychainSecret, writeKeychainSecret } from './keychain';

export const GMAIL_KEYCHAIN_SERVICE = 'com.nexus.gmail.oauth';

export function gmailKeychainAccount(userId: string, googleSub: string): string {
  return `gmail:${userId}:${googleSub}`;
}

export async function writeGmailRefreshToken(userId: string, googleSub: string, token: string): Promise<string> {
  const account = gmailKeychainAccount(userId, googleSub);
  await writeKeychainSecret(GMAIL_KEYCHAIN_SERVICE, account, token);
  return account;
}

export async function deleteGmailRefreshToken(keychainRef: string | null | undefined): Promise<void> {
  if (!keychainRef) return;
  await deleteKeychainSecret(GMAIL_KEYCHAIN_SERVICE, keychainRef);
}

/**
 * Resolve the current tenant's Gmail credential from Keychain. During the beta
 * upgrade only, an older AES-GCM database token is moved once to Keychain and
 * immediately removed from SQLite. New code never writes a token to SQLite.
 */
export async function gmailCredentialFor(
  user: Pick<User, 'id' | 'google_sub' | 'gmail_refresh_token'>,
): Promise<{ refreshToken: string; connectionId: string; externalSub: string; keychainRef: string } | null> {
  if (!user.google_sub) return null;
  const connection = await prisma.integrationConnection.findFirst({
    where: { user_id: user.id, kind: 'GMAIL', status: 'HEALTHY', external_sub: user.google_sub },
    orderBy: { updated_at: 'desc' },
  });
  if (connection?.external_sub && connection.keychain_ref) {
    const refreshToken = await readKeychainSecret(GMAIL_KEYCHAIN_SERVICE, connection.keychain_ref);
    if (refreshToken) {
      return {
        refreshToken,
        connectionId: connection.id,
        externalSub: connection.external_sub,
        keychainRef: connection.keychain_ref,
      };
    }
    await prisma.integrationConnection.update({
      where: { id: connection.id },
      data: { status: 'EXPIRED', last_error: 'KEYCHAIN_CREDENTIAL_MISSING' },
    });
    return null;
  }

  if (!user.gmail_refresh_token) return null;
  let legacyToken: string;
  try {
    legacyToken = decryptSecret(user.gmail_refresh_token);
  } catch {
    // A short-lived beta callback once wrote plaintext. Accept it only for the
    // one-way local migration and erase the database value in the same path.
    legacyToken = user.gmail_refresh_token;
  }
  const keychainRef = await writeGmailRefreshToken(user.id, user.google_sub, legacyToken);
  const migrated = await prisma.integrationConnection.upsert({
    where: {
      user_id_kind_external_sub: {
        user_id: user.id,
        kind: 'GMAIL',
        external_sub: user.google_sub,
      },
    },
    create: {
      user_id: user.id,
      kind: 'GMAIL',
      provider: 'google',
      external_sub: user.google_sub,
      status: 'HEALTHY',
      scopes: 'legacy-migration;health-check-required',
      keychain_ref: keychainRef,
      metadata: { migratedFrom: 'User.gmail_refresh_token' },
    },
    update: {
      status: 'HEALTHY',
      keychain_ref: keychainRef,
      last_error: null,
    },
  });
  await prisma.user.update({
    where: { id: user.id },
    data: { gmail_refresh_token: null },
  });
  return {
    refreshToken: legacyToken,
    connectionId: migrated.id,
    externalSub: user.google_sub,
    keychainRef,
  };
}
