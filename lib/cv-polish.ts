import { z } from 'zod';
import { runObject, type LlmConfig } from './ai';

const MAX_CV_CHARS = 6000;

const polishedCvSchema = z.object({
  name: z.string().describe('Candidate full name if known, otherwise empty'),
  title: z.string().describe('Short professional title, e.g. "Säljare | Butiksförsäljning | Kundrelationer"'),
  summary: z.string().describe('3-5 sentence professional summary grounded only in the input'),
  experience: z.array(
    z.object({
      role: z.string(),
      company: z.string(),
      period: z.string(),
      bullets: z.array(z.string()).min(1).max(5),
    }),
  ),
  education: z.string().describe('Concise education section'),
  skills: z.array(z.string()),
  languages: z.array(z.string()),
});

export type PolishedCv = z.infer<typeof polishedCvSchema>;

/**
 * Fast rule-based cleanup that always runs, even when no LLM is available.
 * Removes accidental all-caps, extra whitespace, duplicated words, and trailing
 * contact info that sometimes leaks into pasted CV text.
 */
export function heuristicPolish(raw: string): string {
  let text = raw
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  // Drop lines that look like pasted contact-info footers (phone/email/address),
  // unless they're in a clear header at the start of the document.
  const lines = text.split('\n');
  const cleanedLines: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) {
      cleanedLines.push('');
      continue;
    }
    const lower = line.toLowerCase();
    const isContactLine = /\+?\d[\d\s\-()]{7,}\d/.test(line) && /\b(gata|väg|gatan|telefon|mobil|phone)\b/i.test(lower);
    const isAddressFooter = i > lines.length / 2 && /\b(gata|väg|gatan)\b/i.test(line) && /\d{4,}/.test(line);
    if (isContactLine || isAddressFooter) continue;
    cleanedLines.push(line);
  }
  text = cleanedLines.join('\n').replace(/\n{3,}/g, '\n\n').trim();

  // Decouple glued-together section headers like "ERFARENHET XPENG" → "ERFARENHET\nXPENG"
  text = text
    .replace(/\b(ERFARENHET|ARBETSLIVSERFARENHET|EXPERIENCE)\s+(?=[A-ZÅÄÖ][a-zåäö])/g, '$1\n')
    .replace(/\b(UTBILDNING|EDUCATION)\s+(?=[A-ZÅÄÖ][a-zåäö])/g, '$1\n')
    .replace(/\b(KOMPETENSER|SKILLS|SPRÅK|LANGUAGES)\s+(?=[A-ZÅÄÖ][a-zåäö])/g, '$1\n');

  // Break very long lines that are actually concatenated sentences (no punctuation).
  text = text.replace(/([a-zåäö])\.([A-ZÅÄÖ])/g, '$1. $2');

  // Fix all-caps words that are not acronyms.
  text = text.replace(/\b([A-ZÅÄÖ]{3,})\b/g, (match) => {
    if (/^(XPENG|IKEA|H&M)$/.test(match)) return match;
    return match.charAt(0) + match.slice(1).toLowerCase();
  });

  return text.slice(0, MAX_CV_CHARS);
}

function renderPolishedCv(cv: PolishedCv): string {
  const lines: string[] = [];
  if (cv.name) lines.push(cv.name);
  if (cv.title) lines.push(cv.title);
  lines.push('');
  if (cv.summary) {
    lines.push('Profil');
    lines.push(cv.summary);
    lines.push('');
  }
  if (cv.experience.length) {
    lines.push('Arbetslivserfarenhet');
    for (const e of cv.experience) {
      lines.push(`${e.role} — ${e.company}, ${e.period}`);
      for (const b of e.bullets) lines.push(`• ${b}`);
      lines.push('');
    }
  }
  if (cv.education) {
    lines.push('Utbildning');
    lines.push(cv.education);
    lines.push('');
  }
  if (cv.skills.length) {
    lines.push('Kompetenser');
    lines.push(cv.skills.join(', '));
    lines.push('');
  }
  if (cv.languages.length) {
    lines.push('Språk');
    lines.push(cv.languages.join(', '));
    lines.push('');
  }
  return lines.join('\n').trim();
}

/**
 * Polish raw CV text into a clean, professional, structured format.
 *
 * 1. Always runs a fast heuristic cleanup.
 * 2. If an LLM config is provided, asks the model to restructure the CV into a
 *    standard Swedish professional format while strictly grounding every claim in
 *    the original input (no invented titles or skills).
 */
export async function polishCvText(
  raw: string,
  llm?: LlmConfig | null,
): Promise<{ text: string; usedLlm: boolean }> {
  const cleaned = heuristicPolish(raw);

  if (!llm || cleaned.length < 60) {
    return { text: cleaned, usedLlm: false };
  }

  try {
    const { object } = await runObject(llm, {
      schema: polishedCvSchema,
      system:
        'You are a Swedish CV editor. Rewrite the messy/pasted CV text into a clean, ' +
        'professional Swedish CV. Ground every claim ONLY in the provided text. Do not ' +
        'invent skills, titles, companies, degrees, or time periods. If information ' +
        'is missing, omit it rather than guessing. Keep the tone confident but concise.',
      prompt: `Original CV text:\n\n${cleaned.slice(0, MAX_CV_CHARS)}`,
      tags: ['cv_polish'],
    });
    return { text: renderPolishedCv(object), usedLlm: true };
  } catch {
    // LLM polish is a quality-of-life improvement; never block the user if it fails.
    return { text: cleaned, usedLlm: false };
  }
}
