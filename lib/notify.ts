import type { Waitpoint } from '@prisma/client';
import { createHash } from 'crypto';
import { sendViaResend } from './apply/email';
import { prisma } from './db';
import { parsePreferences } from './preferences';
import { sendTelegram } from './telegram';

/**
 * Notification subscriber.
 *
 * This reacts to waitpoint state changes and delivers them to the human over
 * whatever channels are configured. It is a *subscriber*, not a driver: it never
 * mutates run state and never throws into the caller. A lost or duplicated
 * notification is harmless because the durable `Waitpoint` row is the source of
 * truth — the human can always find the open item in the review queue.
 *
 * Channels (all optional, best-effort):
 *   - Email   — RESEND_API_KEY + APPLY_FROM_EMAIL (sender) + NOTIFY_EMAIL (recipient)
 *   - Webhook — NOTIFY_WEBHOOK_URL (generic JSON; works with Slack incoming webhooks)
 */

const KIND_LABEL: Record<string, string> = {
  APPROVE_DRAFT: 'Granska ansökningsutkast',
  ANSWER_QUESTION: 'Svara på en konkret fråga',
  SOLVE_CAPTCHA: 'Lös CAPTCHA eller verifieringssteg',
  CONFIRM_SUBMIT: 'Bekräfta inskickning',
};

type MissingField = {
  label?: string;
  reason?: string;
  required?: boolean;
  options?: unknown[];
};

type WaitpointPrompt = {
  summary?: string;
  provider?: string;
  applyUrl?: string;
  liveViewUrl?: string;
  missing?: MissingField[];
  stageReport?: unknown[];
};

type NotificationContext = {
  ownerId: string;
  title: string;
  company: string;
  email: string | null;
  chatId: string | null;
};

function promptOf(wp: Waitpoint): WaitpointPrompt {
  return wp.prompt && typeof wp.prompt === 'object' ? wp.prompt as WaitpointPrompt : {};
}

function waitpointUrl(wp: Waitpoint): string | null {
  const base = process.env.APP_URL?.replace(/\/$/, '');
  return base ? `${base}/autopilot?jobId=${encodeURIComponent(wp.job_key)}` : null;
}

function concreteQuestions(wp: Waitpoint): string[] {
  return (promptOf(wp).missing ?? []).flatMap((field, index) => {
    const label = field.label?.trim();
    if (!label) return [];
    const options = Array.isArray(field.options)
      ? field.options.map(String).map((value) => value.trim()).filter(Boolean).slice(0, 8)
      : [];
    const reason = field.reason?.trim();
    return [`${index + 1}. ${label}${options.length ? ` (${options.join(' / ')})` : ''}${reason ? `\n   Varför: ${reason}` : ''}`];
  });
}

function describe(wp: Waitpoint, context: NotificationContext): { subject: string; text: string } {
  const label = KIND_LABEL[wp.kind] ?? wp.kind;
  const prompt = promptOf(wp);
  const questions = concreteQuestions(wp);
  const link = waitpointUrl(wp);
  const jobLine = `${context.title}${context.company ? ` · ${context.company}` : ''}`;
  const subject = `Nexus: ${label} – ${context.title}`;
  const text = [
    label,
    jobLine,
    prompt.provider ? `Portal: ${prompt.provider}` : '',
    prompt.summary?.trim() ?? '',
    questions.length ? `Det som saknas:\n${questions.join('\n')}` : '',
    link ? `Öppna uppgiften: ${link}` : 'Öppna Autopilot i Nexus för att lösa steget.',
    `Korrelations-ID: ${wp.id}`,
  ].join('\n');
  return { subject, text };
}

async function notificationContext(wp: Waitpoint, ownerId: string): Promise<NotificationContext | null> {
  const [job, user] = await Promise.all([
    prisma.job.findFirst({
      where: { id: wp.job_key, user_id: ownerId },
      select: { title: true, company: true },
    }),
    prisma.user.findUnique({
      where: { id: ownerId },
      select: { email: true, preferences_json: true },
    }),
  ]);
  if (!job || !user) return null;
  return {
    ownerId,
    title: job.title || 'Okänt jobb',
    company: job.company || '',
    email: user.email || null,
    chatId: parsePreferences(user.preferences_json).telegram_chat_id || null,
  };
}

async function deliverEmail(wp: Waitpoint, context: NotificationContext): Promise<boolean> {
  if (!context.email || !process.env.RESEND_API_KEY || !process.env.APPLY_FROM_EMAIL) return false;
  const { subject, text } = describe(wp, context);
  await sendViaResend({ to: context.email, subject, body: text });
  return true;
}

async function deliverWebhook(wp: Waitpoint, context: NotificationContext): Promise<boolean> {
  const url = process.env.NOTIFY_WEBHOOK_URL;
  if (!url) return false;
  const { subject, text } = describe(wp, context);
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    // `text` keeps Slack incoming webhooks happy; the structured fields are there
    // for any other receiver (Telegram bridge, custom endpoint, etc.).
    body: JSON.stringify({
      text: `${subject}\n${text}`,
      correlationId: wp.id,
      waitpoint: { id: wp.id, kind: wp.kind, job_key: wp.job_key, user_id: context.ownerId },
    }),
  });
  if (!response.ok) throw new Error(`Webhook delivery failed (${response.status})`);
  return true;
}

/** Per-user Telegram ping for the job owner — only truly human-needed blockers. */
async function deliverTelegram(wp: Waitpoint, context: NotificationContext): Promise<boolean> {
  // CONFIRM_SUBMIT is auto-resolved by autopilot; don't ping for it.
  if (wp.kind === 'CONFIRM_SUBMIT' || !context.chatId) return false;
  const label = KIND_LABEL[wp.kind] ?? wp.kind;
  const prompt = promptOf(wp);
  const questions = concreteQuestions(wp);
  const link = waitpointUrl(wp);
  const jobLine = `${context.title}${context.company ? ` · ${context.company}` : ''}`;
  // ANSWER_QUESTION: she can just reply with the value in Telegram — the webhook
  // applies it and requeues, so she never leaves the chat during a 100-job batch.
  const answerable = wp.kind === 'ANSWER_QUESTION';
  const buttons = answerable
    ? [[{ text: 'Hoppa över jobbet', callback_data: `skip:${wp.id}` }]]
    : link ? [[{ text: 'Öppna Autopilot', url: link }]] : undefined;
  return sendTelegram(context.chatId, [
    `*Nexus behöver en uppgift*`,
    `*${label}*`,
    `_${jobLine}_`,
    prompt.provider ? `Portal: ${prompt.provider}` : '',
    prompt.summary?.trim() ?? '',
    questions.length ? `*Det som saknas:*\n${questions.join('\n')}` : '',
    answerable ? '*Svara direkt med värdet.* Nexus sparar sann återanvändbar information och fortsätter rätt uppgift automatiskt.' : '',
    `Referens: \`${wp.id.slice(0, 8)}\``,
  ].filter(Boolean).join('\n'), buttons);
}

/** Fire all configured channels. Best-effort: each failure is logged, never thrown. */
export async function notifyWaitpointOpened(wp: Waitpoint): Promise<void> {
  const ownerId = wp.user_id || (await prisma.job.findFirst({ where: { id: wp.job_key }, select: { user_id: true } }).catch(() => null))?.user_id;
  if (!ownerId) return;
  const context = await notificationContext(wp, ownerId);
  if (!context) return;
  const channels = [
    context.email && process.env.RESEND_API_KEY && process.env.APPLY_FROM_EMAIL ? 'email' : null,
    process.env.NOTIFY_WEBHOOK_URL ? 'webhook' : null,
    context.chatId ? 'telegram' : null,
  ].filter((channel): channel is string => Boolean(channel));
  await Promise.all(channels.map((channel) =>
    prisma.deliveryOutbox.upsert({
      where: { dedupe_key: `waitpoint:${wp.id}:${channel}` },
      update: {},
      create: {
        user_id: ownerId,
        channel,
        dedupe_key: `waitpoint:${wp.id}:${channel}`,
        payload: { type: 'waitpoint', waitpointId: wp.id, correlationId: wp.id },
      },
    }),
  ));
}

type WorkerEventKind = 'completed' | 'blocked' | 'failed' | 'unverified' | 'skipped' | 'info';

/** Human-friendly labels for worker terminal milestones. */
const WORKER_EVENT_LABEL: Record<WorkerEventKind, string> = {
  completed: 'En ansökan har skickats',
  blocked: 'Ett jobb har pausats',
  failed: 'Ett jobb misslyckades',
  unverified: 'En ansökan klickades men kunde inte verifieras',
  skipped: 'Ett jobb hoppades över',
  info: 'Nexus-info',
};

/** Send a Telegram ping when the worker reaches a terminal milestone for a job. */
export async function notifyWorkerEvent(args: {
  userId: string;
  kind: WorkerEventKind;
  jobId?: string | null;
  runId?: string | null;
  taskId?: string | null;
  title?: string | null;
  company?: string | null;
  detail?: string | null;
}): Promise<void> {
  const raw = JSON.stringify(args);
  const digest = createHash('sha256').update(raw).digest('hex').slice(0, 24);
  await prisma.deliveryOutbox.create({
    data: {
      user_id: args.userId,
      channel: 'telegram',
      dedupe_key: `worker:${digest}`,
      payload: { type: 'worker_event', correlationId: args.taskId ?? args.jobId ?? digest, ...args },
    },
  }).catch((error: unknown) => {
    if (!(error && typeof error === 'object' && 'code' in error && error.code === 'P2002')) throw error;
  });
}

export async function drainNotificationOutbox(limit = 25): Promise<{ claimed: number; sent: number; failed: number }> {
  const now = new Date();
  const rows = await prisma.deliveryOutbox.findMany({
    where: { status: 'PENDING', next_attempt_at: { lte: now } },
    orderBy: { created_at: 'asc' },
    take: Math.min(Math.max(limit, 1), 100),
  });
  let sent = 0;
  let failed = 0;

  for (const row of rows) {
    const claim = await prisma.deliveryOutbox.updateMany({
      where: { id: row.id, status: 'PENDING' },
      data: { status: 'SENDING', attempt_count: { increment: 1 } },
    });
    if (claim.count === 0) continue;

    try {
      const payload = row.payload as Record<string, unknown>;
      let delivered = true;
      if (payload.type === 'waitpoint') {
        const wp = await prisma.waitpoint.findFirst({ where: { id: String(payload.waitpointId ?? ''), user_id: row.user_id } });
        if (wp) {
          const context = await notificationContext(wp, row.user_id);
          if (!context) throw new Error('Notification owner or job no longer exists');
          if (row.channel === 'email') delivered = await deliverEmail(wp, context);
          else if (row.channel === 'webhook') delivered = await deliverWebhook(wp, context);
          else if (row.channel === 'telegram') delivered = await deliverTelegram(wp, context);
        }
      } else if (payload.type === 'worker_event' && row.channel === 'telegram') {
        const user = await prisma.user.findUnique({ where: { id: row.user_id }, select: { preferences_json: true } });
        const chatId = user ? parsePreferences(user.preferences_json).telegram_chat_id : null;
        if (chatId) {
          const kind = String(payload.kind ?? 'info') as WorkerEventKind;
          const title = typeof payload.title === 'string' ? payload.title : '';
          const company = typeof payload.company === 'string' ? payload.company : '';
          const detail = typeof payload.detail === 'string' ? payload.detail : '';
          const jobLine = title ? `${title}${company ? ` · ${company}` : ''}` : '';
          delivered = await sendTelegram(chatId, [
            `🔔 *${WORKER_EVENT_LABEL[kind] ?? kind}*`,
            jobLine ? `_${jobLine}_` : '',
            detail.slice(0, 300),
          ].filter(Boolean).join('\n'));
        }
      }
      if (!delivered) throw new Error('Delivery provider returned false');
      await prisma.deliveryOutbox.update({ where: { id: row.id }, data: { status: 'SENT', sent_at: new Date(), last_error: null } });
      sent += 1;
    } catch (error) {
      const attempts = row.attempt_count + 1;
      await prisma.deliveryOutbox.update({
        where: { id: row.id },
        data: {
          status: attempts >= 8 ? 'FAILED' : 'PENDING',
          next_attempt_at: new Date(Date.now() + Math.min(60 * 60_000, 5_000 * 2 ** Math.min(attempts, 8))),
          last_error: error instanceof Error ? error.message : String(error),
        },
      });
      failed += 1;
    }
  }
  return { claimed: rows.length, sent, failed };
}
