import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getCurrentUser } from '@/lib/auth';
import { encryptSecret, maskSecret } from '@/lib/crypto';
import { parsePreferences, sanitizePreferences } from '@/lib/preferences';
import { APPLY_ACCOUNT_PASSWORD_PROVIDER } from '@/lib/apply-account';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function passwordMeta(userId: string) {
  const key = await prisma.apiKey.findFirst({
    where: { user_id: userId, provider: APPLY_ACCOUNT_PASSWORD_PROVIDER, is_active: true },
    orderBy: { created_at: 'desc' },
    select: { id: true, masked: true },
  });
  return { configured: Boolean(key), masked: key?.masked ?? null };
}

export async function GET() {
  const user = await getCurrentUser();
  const prefs = parsePreferences(user.preferences_json);
  const password = await passwordMeta(user.id);
  return NextResponse.json({
    success: true,
    account: {
      email: prefs.apply_account_email || user.gmail_email || user.email || '',
      autoCreate: prefs.apply_account_auto_create,
      passwordConfigured: password.configured,
      passwordMasked: password.masked,
    },
  });
}

export async function PUT(req: Request) {
  const user = await getCurrentUser();
  let body: { email?: string; password?: string; autoCreate?: boolean; clearPassword?: boolean };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }

  const email = typeof body.email === 'string' ? body.email.trim() : '';
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return NextResponse.json({ success: false, error: 'E-postadressen ser inte giltig ut.' }, { status: 400 });
  }

  const current = parsePreferences(user.preferences_json);
  const preferences = sanitizePreferences({
    ...current,
    apply_account_email: email,
    apply_account_auto_create: body.autoCreate === true,
  }, current);

  await prisma.user.update({
    where: { id: user.id },
    data: { preferences_json: JSON.stringify(preferences) },
  });

  if (body.clearPassword) {
    await prisma.apiKey.deleteMany({ where: { user_id: user.id, provider: APPLY_ACCOUNT_PASSWORD_PROVIDER } });
  } else if (typeof body.password === 'string' && body.password.trim()) {
    const password = body.password.trim();
    if (password.length < 10) {
      return NextResponse.json({ success: false, error: 'Välj ett lösenord på minst 10 tecken.' }, { status: 400 });
    }
    const ciphertext = encryptSecret(password);
    const existing = await prisma.apiKey.findFirst({
      where: { user_id: user.id, provider: APPLY_ACCOUNT_PASSWORD_PROVIDER },
      orderBy: { created_at: 'desc' },
      select: { id: true },
    });
    if (existing) {
      await prisma.apiKey.update({
        where: { id: existing.id },
        data: { ciphertext, masked: maskSecret(password), is_active: true, label: 'Apply account password' },
      });
    } else {
      await prisma.apiKey.create({
        data: {
          user_id: user.id,
          provider: APPLY_ACCOUNT_PASSWORD_PROVIDER,
          label: 'Apply account password',
          ciphertext,
          masked: maskSecret(password),
          is_active: true,
        },
      });
    }
  }

  const password = await passwordMeta(user.id);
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
