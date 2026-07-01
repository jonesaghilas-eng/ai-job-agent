import type { User } from '@prisma/client';
import { decryptSecret } from '../crypto';
import type { EmailPackage } from './email';

/**
 * Send applications from the user's OWN Gmail via the Gmail HTTPS API (robust on
 * serverless, unlike SMTP). We hold an encrypted Google refresh token (captured
 * at "Connect Gmail" consent) and mint a short-lived access token per send.
 *
 * Requires GOOGLE_CLIENT_ID + GOOGLE_CLIENT_SECRET (the OAuth client) in the env.
 */

export function gmailConfigured(): boolean {
  return Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);
}

export function userHasGmail(user: Pick<User, 'gmail_refresh_token'>): boolean {
  return Boolean(user.gmail_refresh_token);
}

export class GmailSendError extends Error {
  constructor(
    message: string,
    public readonly reason: 'service_disabled' | 'permission_denied' | 'send_failed',
    public readonly status?: number,
  ) {
    super(message);
    this.name = 'GmailSendError';
  }
}

export function gmailErrorMessage(error: unknown): string {
  if (error instanceof GmailSendError) {
    if (error.reason === 'service_disabled') {
      return 'Gmail API är inte aktiverat i Google Cloud-projektet. Aktivera Gmail API och försök igen om några minuter.';
    }
    if (error.reason === 'permission_denied') {
      return 'Gmail saknar behörighet att skicka. Koppla Gmail igen och kontrollera att gmail.send-scope är godkänd.';
    }
  }
  return error instanceof Error ? error.message : 'Gmail send failed';
}

async function accessTokenFor(refreshTokenCipher: string): Promise<string> {
  const refresh_token = decryptSecret(refreshTokenCipher);
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: process.env.GOOGLE_CLIENT_ID!,
      client_secret: process.env.GOOGLE_CLIENT_SECRET!,
      refresh_token,
      grant_type: 'refresh_token',
    }),
  });
  if (!res.ok) {
    throw new Error(`Gmail token refresh failed (${res.status}): ${await res.text()}`);
  }
  const json = (await res.json()) as { access_token?: string };
  if (!json.access_token) throw new Error('Gmail token refresh returned no access_token');
  return json.access_token;
}

function base64url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Build an RFC 2822 MIME message (with optional base64 attachment). */
function buildMime(from: string, pkg: EmailPackage): string {
  const headers = [
    `From: ${from}`,
    `To: ${pkg.to}`,
    `Subject: ${pkg.subject}`,
    'MIME-Version: 1.0',
  ];
  const att = pkg.attachments?.[0];
  if (!att) {
    return [...headers, 'Content-Type: text/plain; charset="UTF-8"', '', pkg.body].join('\r\n');
  }
  const boundary = `nx_${Date.now().toString(36)}`;
  return [
    ...headers,
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset="UTF-8"',
    '',
    pkg.body,
    `--${boundary}`,
    `Content-Type: ${att.contentType || 'application/octet-stream'}; name="${att.filename}"`,
    `Content-Disposition: attachment; filename="${att.filename}"`,
    'Content-Transfer-Encoding: base64',
    '',
    att.content.replace(/(.{76})/g, '$1\r\n'),
    `--${boundary}--`,
  ].join('\r\n');
}

/** Send the application from the user's Gmail. Throws on failure. */
export async function sendViaGmail(
  user: Pick<User, 'gmail_refresh_token' | 'gmail_email' | 'email' | 'name'>,
  pkg: EmailPackage,
): Promise<{ id: string }> {
  if (!user.gmail_refresh_token) throw new Error('No Gmail connection for this user');
  const accessToken = await accessTokenFor(user.gmail_refresh_token);
  const fromAddr = user.gmail_email || user.email || '';
  const from = user.name ? `${user.name} <${fromAddr}>` : fromAddr;
  const raw = base64url(Buffer.from(buildMime(from, pkg), 'utf8'));

  const res = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ raw }),
  });
  if (!res.ok) {
    const detail = await res.text();
    let reason: GmailSendError['reason'] = 'send_failed';
    if (/SERVICE_DISABLED|accessNotConfigured|has not been used|disabled/i.test(detail)) reason = 'service_disabled';
    else if (/PERMISSION_DENIED|insufficient|forbidden/i.test(detail)) reason = 'permission_denied';
    throw new GmailSendError(gmailErrorMessage(new GmailSendError('', reason, res.status)), reason, res.status);
  }
  const json = (await res.json()) as { id?: string };
  return { id: json.id || 'sent' };
}
