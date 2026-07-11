import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { withJobOwner } from '@/lib/worker-scope';
import { sendTelegram } from '@/lib/telegram';
import { parsePreferences } from '@/lib/preferences';
import { recordEvent, JobEventType } from '@/lib/events';
import { z } from 'zod';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Worker-initiated Telegram notifications: job completed, blocked, failed, etc.
 * Keeps the worker (which has no Telegram/DB access of its own) decoupled from
 * messaging while ensuring the user always knows what the agent did or needs.
 */
const payloadSchema = z.object({
  jobKey: z.string().trim().min(1).max(200),
  kind: z.enum(['completed', 'blocked', 'failed', 'unverified', 'skipped', 'info']).default('info'),
  title: z.string().max(300).default(''),
  company: z.string().max(300).default(''),
  detail: z.string().max(4000).default(''),
});

export async function POST(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;

  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }
  const parsed = payloadSchema.safeParse(raw);
  if (!parsed.success) {
    return NextResponse.json({ success: false, error: 'Invalid notification payload' }, { status: 400 });
  }
  const { jobKey, kind, title, company, detail } = parsed.data;

  try {
    await withJobOwner(jobKey, async (userId) => {
      const user = await prisma.user.findUnique({ where: { id: userId }, select: { preferences_json: true } });
      if (!user) return;
      const prefs = parsePreferences(user.preferences_json);
      const chatId = prefs.telegram_chat_id;
      if (!chatId) return;

      const jobLine = title ? `${title}${company ? ` · ${company}` : ''}` : 'Ett jobb';
      const lines: string[] = [];
      if (kind === 'completed') {
        lines.push(`*Ansökan inskickad*`, `_${jobLine}_`);
        if (detail) lines.push(detail);
        lines.push('Ett steg närmare nästa jobb!');
      } else if (kind === 'blocked') {
        lines.push(`*Behöver din hjälp*`, `_${jobLine}_`);
        if (detail) lines.push(detail);
        lines.push('Svara här eller öppna appen så fortsätter vi.');
      } else if (kind === 'failed') {
        lines.push(`*Kunde inte slutföras*`, `_${jobLine}_`);
        if (detail) lines.push(detail);
        lines.push('Jag försöker igen automatiskt, men kolla gärna om något behöver justeras.');
      } else if (kind === 'unverified') {
        lines.push(`*Skickad men obekräftad*`, `_${jobLine}_`);
        if (detail) lines.push(detail);
      } else if (kind === 'skipped') {
        lines.push(`*Hoppade över*`, `_${jobLine}_`);
        if (detail) lines.push(detail);
      } else {
        lines.push(`*Nexus-info*`, `_${jobLine}_`);
        if (detail) lines.push(detail);
      }

      const text = lines.filter(Boolean).join('\n');
      await sendTelegram(chatId, text);

      await recordEvent({
        jobKey,
        type: JobEventType.TELEGRAM_AGENT,
        payload: { source: 'worker_notify', kind, title, company, detail: detail?.slice(0, 200) },
        source: 'worker',
      }).catch(() => {});
    });
  } catch (e) {
    console.error('worker/notify failed:', e instanceof Error ? e.message : e);
    return NextResponse.json(
      { success: false, error: e instanceof Error ? e.message : 'Notification delivery failed' },
      { status: 502 },
    );
  }
  return NextResponse.json({ success: true });
}
