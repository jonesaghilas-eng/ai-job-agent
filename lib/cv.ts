import mammoth from 'mammoth';
import { extractText, extractTextItems, getDocumentProxy } from 'unpdf';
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
    // `extractText(..., { mergePages: true })` flattens many PDF layouts into
    // one long line. Keep the page coordinates instead, rebuilding visual rows
    // locally so standard CV headings and experience rows remain machine- and
    // human-readable. Fall back to unpdf's text path for unusual PDFs.
    const structured = await extractTextItems(pdf);
    const rebuilt = structured.items.map(rebuildPdfPageText).filter(Boolean).join('\n\n').trim();
    if (rebuilt.length >= 30) return rebuilt;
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

type PdfTextItem = { str: string; x: number; y: number; width: number; hasEOL: boolean };

/** Reconstruct visual PDF rows without sending the document to a model. */
export function rebuildPdfPageText(items: PdfTextItem[]): string {
  const rows: Array<{ y: number; items: PdfTextItem[] }> = [];
  for (const item of items) {
    if (!item.str?.trim()) continue;
    const existing = rows.find((row) => Math.abs(row.y - item.y) <= 2.5);
    if (existing) existing.items.push(item);
    else rows.push({ y: item.y, items: [item] });
  }
  return rows
    .sort((left, right) => right.y - left.y)
    .map((row) => row.items
      .sort((left, right) => left.x - right.x)
      .reduce((line, item, index, ordered) => {
        if (index === 0) return item.str.trim();
        const prior = ordered[index - 1];
        const gap = item.x - (prior.x + Math.max(0, prior.width));
        return `${line}${gap > 1.5 ? ' ' : ''}${item.str.trim()}`;
      }, '')
      .replace(/\s+/g, ' ')
      .trim())
    .filter(Boolean)
    .join('\n');
}
