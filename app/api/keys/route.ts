import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getCurrentUser } from '@/lib/auth';
import { encryptSecret, maskSecret } from '@/lib/crypto';
import { isProviderId } from '@/lib/ai';
import { PROVIDERS } from '@/lib/providers';

/** List the current user's LLM keys — masked only, ciphertext never leaves the server. */
export async function GET() {
  const user = await getCurrentUser();
  // Only real LLM-provider keys; the ApiKey table also holds internal secrets
  // (Telegram token, session cookies, apply-account password) that aren't user keys.
  const keys = await prisma.apiKey.findMany({
    where: { user_id: user.id, provider: { in: Object.keys(PROVIDERS) } },
    orderBy: { created_at: 'desc' },
    select: { id: true, provider: true, label: true, masked: true, is_active: true, created_at: true },
  });
  return NextResponse.json({ success: true, keys });
}

/** Add a provider key: validate, encrypt at rest, store a non-reversible mask. */
export async function POST(req: Request) {
  let user: Awaited<ReturnType<typeof getCurrentUser>>;
  try {
    user = await getCurrentUser();
  } catch {
    // Session expired/absent → clean 401 JSON so the client shows "sign in again"
    // instead of choking on a 500 HTML page and looking like nothing happened.
    return NextResponse.json({ success: false, error: 'Not signed in' }, { status: 401 });
  }
  let body: { provider?: string; apiKey?: string; label?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }

  const provider = body.provider?.trim();
  const apiKey = body.apiKey?.trim();

  if (!provider || !isProviderId(provider)) {
    return NextResponse.json({ success: false, error: 'Unknown or missing provider' }, { status: 400 });
  }
  if (!apiKey || apiKey.length < 8) {
    return NextResponse.json({ success: false, error: 'API key looks invalid' }, { status: 400 });
  }

  let ciphertext: string;
  try {
    ciphertext = encryptSecret(apiKey);
  } catch {
    return NextResponse.json(
      { success: false, error: 'Server encryption key not configured (APP_ENCRYPTION_KEY).' },
      { status: 500 },
    );
  }

  const created = await prisma.apiKey.create({
    data: {
      user_id: user.id,
      provider,
      label: body.label?.trim() || null,
      ciphertext,
      masked: maskSecret(apiKey),
      is_active: true,
    },
    select: { id: true, provider: true, label: true, masked: true, is_active: true, created_at: true },
  });

  return NextResponse.json({ success: true, key: created }, { status: 201 });
}

/** Activate/deactivate a key. */
export async function PATCH(req: Request) {
  const user = await getCurrentUser();
  let body: { id?: string; is_active?: boolean };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }
  if (!body.id || typeof body.is_active !== 'boolean') {
    return NextResponse.json({ success: false, error: 'Missing id or is_active' }, { status: 400 });
  }

  const result = await prisma.apiKey.updateMany({
    where: { id: body.id, user_id: user.id },
    data: { is_active: body.is_active },
  });
  if (result.count === 0) {
    return NextResponse.json({ success: false, error: 'Key not found' }, { status: 404 });
  }
  return NextResponse.json({ success: true });
}

/** Delete a key. */
export async function DELETE(req: Request) {
  const user = await getCurrentUser();
  const id = new URL(req.url).searchParams.get('id');
  if (!id) {
    return NextResponse.json({ success: false, error: 'Missing id' }, { status: 400 });
  }
  const result = await prisma.apiKey.deleteMany({ where: { id, user_id: user.id } });
  if (result.count === 0) {
    return NextResponse.json({ success: false, error: 'Key not found' }, { status: 404 });
  }
  return NextResponse.json({ success: true });
}
