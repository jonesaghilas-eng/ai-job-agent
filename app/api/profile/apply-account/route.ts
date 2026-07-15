import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getCurrentUser } from '@/lib/auth';
import { maskSecret } from '@/lib/crypto';
import { parsePreferences, sanitizePreferences } from '@/lib/preferences';
import {
  APPLY_ACCOUNT_KEYCHAIN_SERVICE,
  PORTAL_ACCOUNT_CONSENT_VERSION,
  applyAccountKeychainAccount,
} from '@/lib/apply-account';
import { deleteKeychainSecret, readKeychainSecret, writeKeychainSecret } from '@/lib/keychain';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function passwordMeta(userId: string, email: string) {
  if (!email) return { configured: false, masked: null };
  const value = await readKeychainSecret(APPLY_ACCOUNT_KEYCHAIN_SERVICE, applyAccountKeychainAccount(userId, email));
  return { configured: Boolean(value), masked: value ? maskSecret(value) : null };
}

export async function GET() {
  const user = await getCurrentUser();
  const prefs = parsePreferences(user.preferences_json);
  const email = prefs.apply_account_email || user.gmail_email || user.email || '';
  const password = await passwordMeta(user.id, email);
  return NextResponse.json({
    success: true,
    account: {
      email,
      autoCreate: prefs.apply_account_auto_create
        && prefs.portal_account_consent_version === PORTAL_ACCOUNT_CONSENT_VERSION,
      passwordConfigured: password.configured,
      passwordMasked: password.masked,
    },
  });
}

export async function PUT(req: Request) {
  const user = await getCurrentUser();
  let body: {
    email?: string;
    password?: string;
    autoCreate?: boolean;
    clearPassword?: boolean;
    portalAccountConsentVersion?: string;
  };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }

  const email = typeof body.email === 'string' ? body.email.trim() : '';
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return NextResponse.json({ success: false, error: 'E-postadressen ser inte giltig ut.' }, { status: 400 });
  }
  if (body.autoCreate === true && body.portalAccountConsentVersion !== PORTAL_ACCOUNT_CONSENT_VERSION) {
    return NextResponse.json({ success: false, error: 'Separat versionsbundet samtycke krävs för portalkonton.' }, { status: 409 });
  }

  const current = parsePreferences(user.preferences_json);
  const preferences = sanitizePreferences({
    ...current,
    apply_account_email: email,
    apply_account_auto_create: body.autoCreate === true,
    portal_account_consent_version: body.autoCreate === true ? PORTAL_ACCOUNT_CONSENT_VERSION : '',
  }, current);

  await prisma.user.update({
    where: { id: user.id },
    data: { preferences_json: JSON.stringify(preferences) },
  });

  if (body.clearPassword) {
    if (email) {
      await deleteKeychainSecret(APPLY_ACCOUNT_KEYCHAIN_SERVICE, applyAccountKeychainAccount(user.id, email));
    }
  } else if (typeof body.password === 'string' && body.password.trim()) {
    const password = body.password.trim();
    if (password.length < 10) {
      return NextResponse.json({ success: false, error: 'Välj ett lösenord på minst 10 tecken.' }, { status: 400 });
    }
    if (!email) return NextResponse.json({ success: false, error: 'E-post krävs innan lösenord kan sparas.' }, { status: 400 });
    await writeKeychainSecret(APPLY_ACCOUNT_KEYCHAIN_SERVICE, applyAccountKeychainAccount(user.id, email), password);
  }

  const password = await passwordMeta(user.id, email);
  return NextResponse.json({
    success: true,
    account: {
      email: preferences.apply_account_email,
      autoCreate: preferences.apply_account_auto_create,
      passwordConfigured: password.configured,
      passwordMasked: password.masked,
    },
  });
}
