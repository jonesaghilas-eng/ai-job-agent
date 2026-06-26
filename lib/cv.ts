import mammoth from 'mammoth';
import { extractText, getDocumentProxy } from 'unpdf';
import type { User } from '@prisma/client';
import type { EmailAttachment } from './apply/email';

/**
 * Build an email attachment from the user's stored original CV file, so an
 * application sends the candidate's real document. Returns null if no file was
 * uploaded (text-only CV) — the application still goes out, just without it.
 */
export function cvAttachment(user: Pick<User, 'cv_file' | 'cv_filename' | 'cv_mime'>): EmailAttachment | null {
  if (!user.cv_file) return null;
  return {
    filename: user.cv_filename || 'CV.pdf',
    content: user.cv_file,
    ...(user.cv_mime ? { contentType: user.cv_mime } : {}),
  };
}

/**
 * Extract plain text from an uploaded CV (PDF / DOCX / text). Serverless-safe
 * (unpdf + mammoth, no native deps). Throws on unreadable input so the caller
 * can fall back to asking the user to paste.
 */
export async function extractCvText(bytes: Uint8Array, mime: string, filename: string): Promise<string> {
  const name = (filename || '').toLowerCase();

  if (mime.includes('pdf') || name.endsWith('.pdf')) {
    const pdf = await getDocumentProxy(bytes);
    const { text } = await extractText(pdf, { mergePages: true });
    return (Array.isArray(text) ? text.join('\n') : text).trim();
  }

  if (mime.includes('word') || mime.includes('officedocument') || name.endsWith('.docx')) {
    const result = await mammoth.extractRawText({ buffer: Buffer.from(bytes) });
    return result.value.trim();
  }

  // Plain text / markdown / unknown — best effort.
  return Buffer.from(bytes).toString('utf8').trim();
}
