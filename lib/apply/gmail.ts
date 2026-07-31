import type { User } from '@prisma/client';
import { createHash } from 'node:crypto';
import type { EmailPackage } from './email';
import { gmailCredentialFor } from '../gmail-credentials';

/**
 * Send applications from the user's OWN Gmail via the Gmail HTTPS API (robust on
 * serverless, unlike SMTP). We hold an encrypted Google refresh token (captured
 * at "Connect Gmail" consent) and mint a short-lived access token per send.
 *
 * Requires GOOGLE_CLIENT_ID + GOOGLE_CLIENT_SECRET (the OAuth client) in the env.
 */

export function gmailConfigured(): boolean {
  return Boolean(process.env.GOOGLE_CLIENT_ID);
}

type GmailCredentialUser = Pick<User, 'id' | 'google_sub' | 'gmail_refresh_token'>;

export async function userHasGmail(user: GmailCredentialUser): Promise<boolean> {
  return Boolean(await gmailCredentialFor(user));
}

const accessTokenCache = new Map<string, { token: string; expiresAt: number }>();

export class GmailSendError extends Error {
  constructor(
    message: string,
    public readonly reason: 'service_disabled' | 'permission_denied' | 'send_failed' | 'read_failed',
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
      return 'Gmail saknar behörighet att skicka eller läsa kvitton. Koppla Gmail igen och godkänn gmail.send samt gmail.modify/readonly.';
    }
  }
  return error instanceof Error ? error.message : 'Gmail send failed';
}

export async function accessTokenFor(refreshToken: string): Promise<string> {
  const cacheKey = createHash('sha256').update(refreshToken).digest('hex');
  const cached = accessTokenCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now() + 60_000) return cached.token;

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: process.env.GOOGLE_CLIENT_ID!,
      ...(process.env.GOOGLE_CLIENT_SECRET ? { client_secret: process.env.GOOGLE_CLIENT_SECRET } : {}),
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) {
    throw new Error(`Gmail token refresh failed (${res.status}): ${await res.text()}`);
  }
  const json = (await res.json()) as { access_token?: string; expires_in?: number };
  if (!json.access_token) throw new Error('Gmail token refresh returned no access_token');
  accessTokenCache.set(cacheKey, {
    token: json.access_token,
    expiresAt: Date.now() + Math.max(60, json.expires_in ?? 3600) * 1000,
  });
  return json.access_token;
}

function gmailFailure(detail: string, fallback: GmailSendError['reason'], status: number): GmailSendError {
  let reason = fallback;
  if (/SERVICE_DISABLED|accessNotConfigured|has not been used|disabled/i.test(detail)) reason = 'service_disabled';
  else if (/PERMISSION_DENIED|insufficient|forbidden|Request had insufficient authentication scopes/i.test(detail)) {
    reason = 'permission_denied';
  }
  return new GmailSendError(gmailErrorMessage(new GmailSendError('', reason, status)), reason, status);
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
  user: Pick<User, 'id' | 'google_sub' | 'gmail_refresh_token' | 'gmail_email' | 'email' | 'name'>,
  pkg: EmailPackage,
): Promise<{ id: string }> {
  const credential = await gmailCredentialFor(user);
  if (!credential) throw new Error('No healthy Keychain-backed Gmail connection for this user');
  const accessToken = await accessTokenFor(credential.refreshToken);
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
    throw gmailFailure(detail, 'send_failed', res.status);
  }
  const json = (await res.json()) as { id?: string };
  return { id: json.id || 'sent' };
}

export interface GmailMessageSummary {
  id: string;
  threadId?: string;
  snippet?: string;
  internalDate?: string;
  headers: Record<string, string>;
}

type GmailPayloadPart = {
  mimeType?: string;
  body?: { data?: string };
  parts?: GmailPayloadPart[];
};

async function gmailGet<T>(
  user: GmailCredentialUser,
  path: string,
  params?: URLSearchParams,
): Promise<T> {
  const credential = await gmailCredentialFor(user);
  if (!credential) throw new Error('No healthy Keychain-backed Gmail connection for this user');
  const accessToken = await accessTokenFor(credential.refreshToken);
  const url = new URL(`https://gmail.googleapis.com/gmail/v1/users/me/${path}`);
  if (params) {
    for (const [key, value] of params.entries()) url.searchParams.append(key, value);
  }
  const res = await fetch(url, { headers: { Authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(25_000) });
  if (!res.ok) {
    const detail = await res.text();
    throw gmailFailure(detail, 'read_failed', res.status);
  }
  return (await res.json()) as T;
}

export async function searchGmailMessages(
  user: GmailCredentialUser,
  query: string,
  maxResults = 10,
): Promise<{ id: string; threadId?: string }[]> {
  const params = new URLSearchParams({ q: query, maxResults: String(Math.min(Math.max(maxResults, 1), 25)) });
  const json = await gmailGet<{ messages?: { id: string; threadId?: string }[] }>(user, 'messages', params);
  return json.messages ?? [];
}

export async function getGmailMessageSummary(
  user: GmailCredentialUser,
  id: string,
): Promise<GmailMessageSummary> {
  const params = new URLSearchParams({ format: 'metadata' });
  for (const header of ['Subject', 'From', 'To', 'Date']) params.append('metadataHeaders', header);
  const json = await gmailGet<{
    id: string;
    threadId?: string;
    snippet?: string;
    internalDate?: string;
    payload?: { headers?: { name: string; value: string }[] };
  }>(user, `messages/${encodeURIComponent(id)}`, params);
  const headers: Record<string, string> = {};
  for (const header of json.payload?.headers ?? []) headers[header.name.toLowerCase()] = header.value;
  return { id: json.id, threadId: json.threadId, snippet: json.snippet, internalDate: json.internalDate, headers };
}

function decodeGmailBody(data: string): string {
  return Buffer.from(data.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
}

function collectTextParts(part: GmailPayloadPart | undefined, out: string[] = []): string[] {
  if (!part) return out;
  if (part.body?.data && /text\/(plain|html)/i.test(part.mimeType ?? '')) {
    out.push(decodeGmailBody(part.body.data));
  }
  for (const child of part.parts ?? []) collectTextParts(child, out);
  return out;
}

export async function getGmailMessageText(
  user: GmailCredentialUser,
  id: string,
): Promise<GmailMessageSummary & { text: string }> {
  const params = new URLSearchParams({ format: 'full' });
  const json = await gmailGet<{
    id: string;
    threadId?: string;
    snippet?: string;
    internalDate?: string;
    payload?: GmailPayloadPart & { headers?: { name: string; value: string }[] };
  }>(user, `messages/${encodeURIComponent(id)}`, params);
  const headers: Record<string, string> = {};
  for (const header of json.payload?.headers ?? []) headers[header.name.toLowerCase()] = header.value;
  const text = collectTextParts(json.payload).join('\n\n');
  return {
    id: json.id,
    threadId: json.threadId,
    snippet: json.snippet,
    internalDate: json.internalDate,
    headers,
    text: text || json.snippet || '',
  };
}
