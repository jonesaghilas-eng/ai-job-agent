import type { User } from '@prisma/client';
import { getGmailMessageText, searchGmailMessages } from './gmail';

export type InboxVerificationResult =
  | { found: false; reason: string }
  | {
      found: true;
      kind: 'code' | 'magic_link';
      code?: string;
      magicLink?: string;
      messageId: string;
      subject: string;
      from: string;
      snippet?: string;
    };

function normalize(value: string): string {
  return value.toLowerCase().replace(/[^a-zåäö0-9]+/gi, ' ').replace(/\s+/g, ' ').trim();
}

function hostToken(url: string | null | undefined): string | null {
  try {
    const host = new URL(url ?? '').hostname.replace(/^www\./, '');
    return host.split('.').slice(0, -1).join(' ') || host;
  } catch {
    return null;
  }
}

type VerificationQuery = {
  provider?: string | null;
  company?: string | null;
  jobTitle?: string | null;
  applyUrl?: string | null;
  expectedEmail?: string | null;
  createdAfter?: Date | string | null;
};

function createdAfterDate(value: VerificationQuery['createdAfter']): Date {
  const parsed = value ? new Date(value) : new Date(Date.now() - 30 * 60 * 1000);
  if (!Number.isFinite(parsed.getTime())) return new Date(Date.now() - 30 * 60 * 1000);
  return new Date(Math.max(parsed.getTime() - 10 * 60 * 1000, Date.now() - 24 * 60 * 60 * 1000));
}

function queries(args: VerificationQuery): string[] {
  const host = hostToken(args.applyUrl);
  const provider = args.provider && args.provider !== 'Generic' ? args.provider : null;
  const company = args.company?.replace(/\b(ab|sverige|sweden|group|stores)\b/gi, '').trim();
  const base = `after:${Math.floor(createdAfterDate(args.createdAfter).getTime() / 1000)}`;
  return [
    provider ? `${provider} kod ${base}` : '',
    provider ? `${provider} code ${base}` : '',
    host ? `${host} kod ${base}` : '',
    host ? `${host} code ${base}` : '',
    company ? `"${company}" kod ${base}` : '',
    company ? `"${company}" code ${base}` : '',
    `("bekräftelsekod" OR "engångskod" OR "verification code" OR "magic link" OR "login code") ${base}`,
    args.expectedEmail ? `to:${args.expectedEmail} (kod OR code OR verify OR verifiera) ${base}` : '',
  ].filter(Boolean);
}

function extractCode(text: string): string | null {
  const patterns = [
    /(?:kod|koden|bekräftelsekod|engångskod|verifieringskod|code|verification code|login code|one[-\s]?time code)[^\d]{0,80}(\d{4,8})/i,
    /(\d{4,8})[^\d]{0,80}(?:kod|koden|bekräftelsekod|engångskod|verifieringskod|code|verification code|login code)/i,
  ];
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match?.[1]) return match[1];
  }
  if (/(kod|code|verify|verifiera|login|sign in|logga in)/i.test(text)) {
    const standalone = text.match(/\b(\d{4,8})\b/);
    if (standalone?.[1]) return standalone[1];
  }
  return null;
}

function extractMagicLink(text: string, applyUrl?: string | null): string | null {
  const links = [...text.matchAll(/https?:\/\/[^\s"'<>]+/g)]
    .map((m) => m[0].replace(/[).,\]]+$/g, ''))
    .filter((url) => !/google\.com|gmail\.com|schema\.org|w3\.org/i.test(url));
  const host = hostToken(applyUrl);
  const scored = links
    .map((url) => {
      const hay = normalize(url);
      let score = 0;
      if (/verify|confirm|auth|login|magic|reset|token|code|candidate|apply|application/.test(hay)) score += 2;
      if (host && hay.includes(normalize(host).split(' ')[0] ?? '')) score += 2;
      return { url, score };
    })
    .sort((a, b) => b.score - a.score);
  return scored.find((x) => x.score > 0)?.url ?? null;
}

function relevant(args: VerificationQuery, text: string): boolean {
  const hay = normalize(text);
  const provider = normalize(args.provider ?? '');
  const host = normalize(hostToken(args.applyUrl) ?? '');
  const companyTokens = normalize(args.company ?? '').split(' ').filter((t) => t.length >= 4);
  const titleTokens = normalize(args.jobTitle ?? '').split(' ').filter((t) => t.length >= 5);
  if (provider && provider !== 'generic' && hay.includes(provider)) return true;
  if (host && host.split(' ').some((t) => t.length >= 4 && hay.includes(t))) return true;
  if (companyTokens.some((t) => hay.includes(t))) return true;
  return titleTokens.some((t) => hay.includes(t));
}

export async function findInboxVerification(
  user: Pick<User, 'id' | 'google_sub' | 'gmail_refresh_token'>,
  args: VerificationQuery,
): Promise<InboxVerificationResult> {
  const seen = new Set<string>();
  const createdAfter = createdAfterDate(args.createdAfter).getTime();
  for (const query of queries(args)) {
    const hits = await searchGmailMessages(user, query, 10);
    for (const hit of hits) {
      if (seen.has(hit.id)) continue;
      seen.add(hit.id);
      const message = await getGmailMessageText(user, hit.id);
      const messageAt = Number(message.internalDate ?? 0);
      if (!messageAt || messageAt < createdAfter) continue;
      const full = `${message.headers.subject ?? ''}\n${message.headers.from ?? ''}\n${message.snippet ?? ''}\n${message.text}`;
      if (!relevant(args, full)) continue;
      const code = extractCode(full);
      if (code) {
        return {
          found: true,
          kind: 'code',
          code,
          messageId: message.id,
          subject: message.headers.subject ?? '',
          from: message.headers.from ?? '',
          snippet: message.snippet,
        };
      }
      const magicLink = extractMagicLink(full, args.applyUrl);
      if (magicLink) {
        return {
          found: true,
          kind: 'magic_link',
          magicLink,
          messageId: message.id,
          subject: message.headers.subject ?? '',
          from: message.headers.from ?? '',
          snippet: message.snippet,
        };
      }
    }
  }
  return { found: false, reason: seen.size === 0 ? 'no_recent_messages' : 'no_code_or_magic_link_found' };
}
