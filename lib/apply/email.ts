/**
 * Email application adapter.
 *
 * Composes a ready-to-send application email from the job + approved cover
 * letter. Sending is tiered for robustness:
 *   - if RESEND_API_KEY + APPLY_FROM_EMAIL are set → send automatically;
 *   - otherwise the caller falls back to a one-click `mailto:` (zero-config).
 *
 * Resend is called via its REST API (no SDK dependency).
 */

export interface EmailPackage {
  to: string;
  subject: string;
  body: string;
}

export function composeApplicationEmail(args: {
  to: string;
  jobTitle: string;
  company: string;
  applicantName: string;
  coverLetter: string;
}): EmailPackage {
  const subject = `Ansökan: ${args.jobTitle} – ${args.applicantName}`;
  const body = `${args.coverLetter.trim()}\n\nMed vänliga hälsningar,\n${args.applicantName}`;
  return { to: args.to, subject, body };
}

/** A mailto: link that opens the user's mail client pre-filled. Always available. */
export function buildMailto(pkg: EmailPackage): string {
  const params = new URLSearchParams({ subject: pkg.subject, body: pkg.body });
  return `mailto:${encodeURIComponent(pkg.to)}?${params.toString()}`;
}

export function canAutoSendEmail(): boolean {
  return Boolean(process.env.RESEND_API_KEY && process.env.APPLY_FROM_EMAIL);
}

/** Send via Resend's REST API. Throws on failure. */
export async function sendViaResend(pkg: EmailPackage): Promise<{ id: string }> {
  const apiKey = process.env.RESEND_API_KEY;
  const from = process.env.APPLY_FROM_EMAIL;
  if (!apiKey || !from) {
    throw new Error('Email auto-send not configured (RESEND_API_KEY / APPLY_FROM_EMAIL).');
  }

  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from,
      to: [pkg.to],
      subject: pkg.subject,
      text: pkg.body,
    }),
  });

  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`Resend send failed (${res.status}): ${detail}`);
  }
  const data = (await res.json()) as { id: string };
  return data;
}
