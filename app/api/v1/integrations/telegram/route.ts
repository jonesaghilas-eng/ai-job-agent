import { NextResponse } from 'next/server';
import { withUser } from '@/lib/with-tenant';
import { prisma } from '@/lib/db';
import { createTelegramPairing, revokeTelegramPairing } from '@/lib/telegram-pairing';
import { getBotUsername, sendTelegram, telegramConfigured } from '@/lib/telegram';

export async function GET() {
  return withUser(async (user) => {
  const configured = await telegramConfigured();
  const binding = await prisma.telegramBinding.findFirst({
    where: { user_id: user.id, status: { in: ['ACTIVE', 'PENDING'] } },
    orderBy: { updated_at: 'desc' },
  });
  const botUsername = configured ? await getBotUsername() : null;
  if (!binding) return NextResponse.json({ configured, connected: false, status: 'NOT_CONNECTED', botUsername });
  return NextResponse.json({
    configured,
    connected: binding.status === 'ACTIVE',
    status: binding.status,
    pairingCode: binding.status === 'PENDING' ? binding.pairing_code : null,
    expiresAt: binding.status === 'PENDING' ? binding.expires_at : null,
    deviceName: binding.device_name,
    botUsername,
  });
  });
}

export async function POST(request: Request) {
  const body = await request.json().catch(() => ({})) as { action?: string; deviceName?: string };
  return withUser(async (user) => {
  if (!(await telegramConfigured())) {
    return NextResponse.json({ success: false, error: 'TELEGRAM_NOT_CONFIGURED' }, { status: 503 });
  }
  if (body.action === 'TEST') {
    const binding = await prisma.telegramBinding.findFirst({
      where: { user_id: user.id, status: 'ACTIVE', chat_id: { not: null } },
      orderBy: { activated_at: 'desc' },
    });
    if (!binding?.chat_id) return NextResponse.json({ success: false, error: 'TELEGRAM_NOT_CONNECTED' }, { status: 409 });
    const sent = await sendTelegram(binding.chat_id, '🔔 Testnotis från Nexus — rätt profil är kopplad.');
    return NextResponse.json({ success: sent }, { status: sent ? 200 : 502 });
  }
  const pairing = await createTelegramPairing({
    userId: user.id,
    deviceName: typeof body.deviceName === 'string' ? body.deviceName.slice(0, 80) : 'Nexus Desktop',
  });
  return NextResponse.json({
    success: true,
    connected: pairing.status === 'ACTIVE',
    status: pairing.status,
    pairingCode: pairing.pairingCode,
    expiresAt: pairing.expiresAt,
    botUsername: await getBotUsername(),
  });
  });
}

export async function DELETE() {
  return withUser(async (user) => {
    await revokeTelegramPairing(user.id);
    return NextResponse.json({ success: true });
  });
}
