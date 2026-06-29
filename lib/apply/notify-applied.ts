import type { User } from '@prisma/client';
import { sendViaGmail, userHasGmail } from './gmail';

/**
 * Send the user a confirmation of a submitted application FROM their own connected
 * Gmail, so every application produces a record in their inbox — even when the
 * employer doesn't auto-acknowledge. Best-effort: a failure here must never undo a
 * submission, so it's logged and swallowed.
 */
export async function sendAppliedConfirmation(
  user: Pick<User, 'gmail_refresh_token' | 'gmail_email' | 'email' | 'name'>,
  job: { title: string; company: string },
  opts: { method: 'formulär' | 'mejl'; url?: string | null },
): Promise<void> {
  const to = user.gmail_email || user.email;
  if (!to || !userHasGmail(user)) return; // no connected Gmail → nothing to send

  const subject = `✅ Ansökan skickad: ${job.title} – ${job.company}`;
  const body = [
    'Din ansökan har skickats av din AI-jobbagent.',
    '',
    `Tjänst:        ${job.title}`,
    `Arbetsgivare:  ${job.company}`,
    `Metod:         ${opts.method === 'formulär' ? 'Webbformulär' : 'E-post'}`,
    opts.url ? `Bekräftelsesida: ${opts.url}` : '',
    '',
    'Du får detta så att du har en kvittens på varje ansökan i din inkorg.',
    '— Nexus',
  ]
    .filter(Boolean)
    .join('\n');

  try {
    await sendViaGmail(user, { to, subject, body });
  } catch (e) {
    console.error('sendAppliedConfirmation failed:', e instanceof Error ? e.message : e);
  }
}
