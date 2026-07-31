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
import { AUTONOMY_POLICY_VERSION } from '@/lib/autonomy/policy';
import { runWithTenant } from '@/lib/tenant';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function passwordMeta(userId: string, email: string) {
  if (!email) return { configured: false, masked: null };
  const value = await readKeychainSecret(APPLY_ACCOUNT_KEYCHAIN_SERVICE, applyAccountKeychainAccount(userId, email));
  return { configured: Boolean(value), masked: value ? maskSecret(value) : null };
}

export async function GET() {
  const user = await getCurrentUser();
  return runWithTenant(user.id, async () => {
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
      cvUpload: prefs.cv_upload_consent_version === AUTONOMY_POLICY_VERSION,
      termsAccept: prefs.terms_consent_version === AUTONOMY_POLICY_VERSION,
      emailSend: prefs.email_send_consent_version === AUTONOMY_POLICY_VERSION,
    },
  });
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
    cvUpload?: boolean;
    termsAccept?: boolean;
    emailSend?: boolean;
    autonomyConsentVersion?: string;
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
  if ((body.cvUpload === true || body.termsAccept === true || body.emailSend === true)
    && body.autonomyConsentVersion !== AUTONOMY_POLICY_VERSION) {
    return NextResponse.json({ success: false, error: 'Exakt policyversion krävs för varje autonom behörighet.' }, { status: 409 });
  }
  if (typeof body.password === 'string' && body.password.trim()) {
    const candidatePassword = body.password.trim();
    if (candidatePassword.length < 10) {
      return NextResponse.json({ success: false, error: 'Välj ett lösenord på minst 10 tecken.' }, { status: 400 });
    }
    if (!email) return NextResponse.json({ success: false, error: 'E-post krävs innan lösenord kan sparas.' }, { status: 400 });
  }
  return runWithTenant(user.id, async () => {

  const current = parsePreferences(user.preferences_json);
  const preferences = sanitizePreferences({
    ...current,
    apply_account_email: email,
    apply_account_auto_create: body.autoCreate === true,
    portal_account_consent_version: body.autoCreate === true ? PORTAL_ACCOUNT_CONSENT_VERSION : '',
    autonomy_policy_version: AUTONOMY_POLICY_VERSION,
    cv_upload_consent_version: body.cvUpload === true ? AUTONOMY_POLICY_VERSION : '',
    terms_consent_version: body.termsAccept === true ? AUTONOMY_POLICY_VERSION : '',
    email_send_consent_version: body.emailSend === true ? AUTONOMY_POLICY_VERSION : '',
  }, current);

  // Keychain is the sole credential authority. Perform that fail-closed
  // operation before enabling any database policy that could consume it.
  if (body.clearPassword) {
    if (email) {
      await deleteKeychainSecret(APPLY_ACCOUNT_KEYCHAIN_SERVICE, applyAccountKeychainAccount(user.id, email));
    }
  } else if (typeof body.password === 'string' && body.password.trim()) {
    const password = body.password.trim();
    await writeKeychainSecret(APPLY_ACCOUNT_KEYCHAIN_SERVICE, applyAccountKeychainAccount(user.id, email), password);
  }

  await prisma.user.update({
    where: { id: user.id },
    data: { preferences_json: JSON.stringify(preferences) },
  });

  const password = await passwordMeta(user.id, email);
  return NextResponse.json({
    success: true,
    account: {
      email: preferences.apply_account_email,
      autoCreate: preferences.apply_account_auto_create,
      passwordConfigured: password.configured,
      passwordMasked: password.masked,
      cvUpload: preferences.cv_upload_consent_version === AUTONOMY_POLICY_VERSION,
      termsAccept: preferences.terms_consent_version === AUTONOMY_POLICY_VERSION,
      emailSend: preferences.email_send_consent_version === AUTONOMY_POLICY_VERSION,
    },
  });
  });
}
