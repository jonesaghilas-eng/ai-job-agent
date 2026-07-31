import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getCurrentUser } from '@/lib/auth';
import { runWithTenant } from '@/lib/tenant';
import { maskSecret } from '@/lib/crypto';
import { isProviderId } from '@/lib/ai';
import { deleteKeychainSecret, writeKeychainSecret } from '@/lib/keychain';
import { parsePreferences, sanitizePreferences } from '@/lib/preferences';
import {
  OPENROUTER_KEYCHAIN_SERVICE,
  openRouterKeychainAccount,
  openRouterKeychainRef,
  OPENROUTER_CONSENT_VERSION,
} from '@/lib/openrouter';

/** List the current user's LLM keys — masked only, ciphertext never leaves the server. */
export async function GET() {
  const user = await getCurrentUser();
  return runWithTenant(user.id, async () => {
  // Only real LLM-provider keys; the ApiKey table also holds internal secrets
  // (Telegram token, session cookies, apply-account password) that aren't user keys.
  const keys = await prisma.apiKey.findMany({
    where: {
      user_id: user.id,
      provider: 'openrouter',
      ciphertext: openRouterKeychainRef(user.id),
    },
    orderBy: { created_at: 'desc' },
    select: { id: true, provider: true, label: true, masked: true, is_active: true, created_at: true },
  });
  return NextResponse.json({ success: true, keys });
  });
}

/** Store the v1 OpenRouter credential in Keychain; SQLite keeps metadata only. */
export async function POST(req: Request) {
  let user: Awaited<ReturnType<typeof getCurrentUser>>;
  try {
    user = await getCurrentUser();
  } catch {
    // Session expired/absent → clean 401 JSON so the client shows "sign in again"
    // instead of choking on a 500 HTML page and looking like nothing happened.
    return NextResponse.json({ success: false, error: 'Not signed in' }, { status: 401 });
  }
  let body: { provider?: string; apiKey?: string; label?: string; consentVersion?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }
  return runWithTenant(user.id, async () => {

  const provider = body.provider?.trim();
  const apiKey = body.apiKey?.trim();

  if (!provider || !isProviderId(provider)) {
    return NextResponse.json({ success: false, error: 'Unknown or missing provider' }, { status: 400 });
  }
  if (provider !== 'openrouter') {
    return NextResponse.json({ success: false, error: 'OpenRouter är enda tillåtna modellgateway i v1.' }, { status: 400 });
  }
  if (body.consentVersion !== OPENROUTER_CONSENT_VERSION) {
    return NextResponse.json({ success: false, error: 'Versionsbundet samtycke krävs för datareducerad OpenRouter-användning.' }, { status: 409 });
  }
  if (!apiKey || apiKey.length < 8) {
    return NextResponse.json({ success: false, error: 'API key looks invalid' }, { status: 400 });
  }

  try {
    await writeKeychainSecret(OPENROUTER_KEYCHAIN_SERVICE, openRouterKeychainAccount(user.id), apiKey);
  } catch {
    return NextResponse.json(
      { success: false, error: 'macOS Keychain är inte tillgänglig.' },
      { status: 500 },
    );
  }

  const created = await prisma.$transaction(async (tx) => {
    await tx.apiKey.updateMany({ where: { user_id: user.id, provider }, data: { is_active: false } });
    const metadata = await tx.apiKey.create({
      data: {
        user_id: user.id,
        provider,
        label: body.label?.trim() || 'macOS Keychain',
        ciphertext: openRouterKeychainRef(user.id),
        masked: maskSecret(apiKey),
        is_active: true,
      },
      select: { id: true, provider: true, label: true, masked: true, is_active: true, created_at: true },
    });
    const preferences = sanitizePreferences({
      ...parsePreferences(user.preferences_json),
      external_model_consent_version: OPENROUTER_CONSENT_VERSION,
    }, parsePreferences(user.preferences_json));
    await tx.user.update({ where: { id: user.id }, data: { preferences_json: JSON.stringify(preferences) } });
    return metadata;
  });

  return NextResponse.json({ success: true, key: created }, { status: 201 });
  });
}

/** Activate/deactivate a key. */
export async function PATCH(req: Request) {
  const user = await getCurrentUser();
  let body: { id?: string; is_active?: boolean; consentVersion?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }
  if (!body.id || typeof body.is_active !== 'boolean') {
    return NextResponse.json({ success: false, error: 'Missing id or is_active' }, { status: 400 });
  }
  if (body.is_active && body.consentVersion !== OPENROUTER_CONSENT_VERSION) {
    return NextResponse.json({ success: false, error: 'Versionsbundet OpenRouter-samtycke krävs.' }, { status: 409 });
  }
  return runWithTenant(user.id, async () => {

  const existing = await prisma.apiKey.findFirst({ where: { id: body.id, user_id: user.id }, select: { provider: true, ciphertext: true } });
  if (body.is_active && (existing?.provider !== 'openrouter' || existing.ciphertext !== openRouterKeychainRef(user.id))) {
    return NextResponse.json({ success: false, error: 'Legacydatabasnycklar kan inte återaktiveras; spara nyckeln i Keychain igen.' }, { status: 409 });
  }
  const result = await prisma.$transaction(async (tx) => {
    const changed = await tx.apiKey.updateMany({
      where: { id: body.id, user_id: user.id },
      data: { is_active: body.is_active },
    });
    if (changed.count > 0) {
      const current = parsePreferences(user.preferences_json);
      const preferences = sanitizePreferences({
        ...current,
        external_model_consent_version: body.is_active ? OPENROUTER_CONSENT_VERSION : '',
      }, current);
      await tx.user.update({ where: { id: user.id }, data: { preferences_json: JSON.stringify(preferences) } });
    }
    return changed;
  });
  if (result.count === 0) {
    return NextResponse.json({ success: false, error: 'Key not found' }, { status: 404 });
  }
  return NextResponse.json({ success: true });
  });
}

/** Delete a key. */
export async function DELETE(req: Request) {
  const user = await getCurrentUser();
  const id = new URL(req.url).searchParams.get('id');
  if (!id) {
    return NextResponse.json({ success: false, error: 'Missing id' }, { status: 400 });
  }
  return runWithTenant(user.id, async () => {
  const existing = await prisma.apiKey.findFirst({ where: { id, user_id: user.id }, select: { provider: true, is_active: true } });
  const result = await prisma.$transaction(async (tx) => {
    const deleted = await tx.apiKey.deleteMany({ where: { id, user_id: user.id } });
    if (deleted.count > 0 && existing?.provider === 'openrouter' && existing.is_active) {
      const current = parsePreferences(user.preferences_json);
      const preferences = sanitizePreferences({ ...current, external_model_consent_version: '' }, current);
      await tx.user.update({ where: { id: user.id }, data: { preferences_json: JSON.stringify(preferences) } });
    }
    return deleted;
  });
  if (result.count === 0) {
    return NextResponse.json({ success: false, error: 'Key not found' }, { status: 404 });
  }
  if (existing?.provider === 'openrouter' && existing.is_active) {
    await deleteKeychainSecret(OPENROUTER_KEYCHAIN_SERVICE, openRouterKeychainAccount(user.id));
  }
  return NextResponse.json({ success: true });
  });
}
