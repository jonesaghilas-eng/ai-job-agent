import type { Waitpoint } from '@prisma/client';
import { sendViaResend } from './apply/email';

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
  APPROVE_DRAFT: 'Approve a drafted application',
  ANSWER_QUESTION: 'Answer a screening question',
  SOLVE_CAPTCHA: 'Solve a CAPTCHA to continue',
  CONFIRM_SUBMIT: 'Confirm & submit an application',
};

function waitpointUrl(): string | null {
  const base = process.env.APP_URL?.replace(/\/$/, '');
  return base ? `${base}/waitpoints` : null;
}

function describe(wp: Waitpoint): { subject: string; text: string } {
  const label = KIND_LABEL[wp.kind] ?? wp.kind;
  const link = waitpointUrl();
  const subject = `Nexus needs you: ${label}`;
  const text = [
    `Nexus paused and needs a one-tap action from you.`,
    ``,
    `Action: ${label}`,
    `Job: ${wp.job_key}`,
    link ? `Open: ${link}` : `Open the Waitpoints page in Nexus to resolve it.`,
  ].join('\n');
  return { subject, text };
}

async function deliverEmail(wp: Waitpoint): Promise<void> {
  const to = process.env.NOTIFY_EMAIL;
  if (!to || !process.env.RESEND_API_KEY || !process.env.APPLY_FROM_EMAIL) return;
  const { subject, text } = describe(wp);
  await sendViaResend({ to, subject, body: text });
}

async function deliverWebhook(wp: Waitpoint): Promise<void> {
  const url = process.env.NOTIFY_WEBHOOK_URL;
  if (!url) return;
  const { subject, text } = describe(wp);
  await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    // `text` keeps Slack incoming webhooks happy; the structured fields are there
    // for any other receiver (Telegram bridge, custom endpoint, etc.).
    body: JSON.stringify({
      text: `${subject}\n${text}`,
      waitpoint: { id: wp.id, kind: wp.kind, job_key: wp.job_key },
    }),
  });
}

/** Fire all configured channels. Best-effort: each failure is logged, never thrown. */
export async function notifyWaitpointOpened(wp: Waitpoint): Promise<void> {
  const results = await Promise.allSettled([deliverEmail(wp), deliverWebhook(wp)]);
  for (const r of results) {
    if (r.status === 'rejected') {
      console.error(`notifyWaitpointOpened delivery failed for ${wp.id}:`, r.reason);
    }
  }
}
