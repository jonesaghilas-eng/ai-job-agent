/**
 * Interprets free-form Telegram replies so the user can answer pending profile
 * questions / waitpoints without leaving the chat. Parsing is deterministic and
 * host-local: an OTP, magic link, personal identifier or other user reply must
 * never be copied into an external model prompt.
 */

import { z } from 'zod';
import { parsePreferences, sanitizePreferences } from '../preferences';
import { mutatePreferences } from '../preferences-store';
import { answerWaitpoint, latestOpenQuestion } from './answer-waitpoint';
import type { User } from '@prisma/client';
import { upsertCandidateAnswer } from '../profile-memory';

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9åäö]+/g, '_').replace(/^_|_$/g, '').slice(0, 40);

export type TelegramAnswerResult =
  | { intent: 'answer'; saved: string[]; requeued: number; reply: string }
  | { intent: 'question'; reply: string }
  | { intent: 'skip'; reply: string }
  | { intent: 'greeting'; reply: string }
  | { intent: 'unrelated'; reply: string }
  | { intent: 'unclear'; reply: string };

interface FieldNeed {
  key: string;
  label: string;
}

const TRANSIENT_ANSWER = /verifieringskod|bekräftelsekod|engångskod|e-?postkod|sms[-\s]?kod|2fa|mfa|magic link|bankid|one[-\s]?time|otp/i;

function deterministicAnswer(message: string, needs: FieldNeed[]): { key: string; label: string; value: string }[] {
  const value = message.trim();
  if (!value || /^(status|hjälp|help|\/status|\/help|hoppa över|skip)$/i.test(value)) return [];
  if (needs.length === 1 && !value.endsWith('?')) return [{ ...needs[0], value }];

  const lines = value.split(/\n+/).map((line) => line.trim()).filter(Boolean);
  return lines.flatMap((line, index) => {
    const numbered = line.match(/^\d+[.)]\s*(.+)$/);
    if (numbered && needs[index]) return [{ ...needs[index], value: numbered[1].trim() }];
    const pair = line.match(/^([^:]{2,120}):\s*(.+)$/);
    if (!pair) return [];
    const label = pair[1].trim();
    const need = needs.find((candidate) => candidate.label.toLowerCase() === label.toLowerCase() || slug(candidate.label) === slug(label));
    return need ? [{ ...need, value: pair[2].trim() }] : [];
  });
}

function detectIntentAndFields(
  message: string,
  needs: FieldNeed[],
): { intent: 'answer' | 'question' | 'skip' | 'greeting' | 'unrelated' | 'unclear'; fields?: { key: string; label: string; value: string }[] } {
  const trimmed = message.trim();
  if (/^(hej|hejsan|hallå|hello|hi)[!. ]*$/i.test(trimmed)) return { intent: 'greeting' };
  if (/^(hoppa över|hoppa over|skip|ignorera)[!. ]*$/i.test(trimmed)) return { intent: 'skip' };
  const fields = deterministicAnswer(trimmed, needs);
  if (fields.length) return { intent: 'answer', fields };
  if (trimmed.endsWith('?') || /^(vad|hur|varför|varfor|kan du|status|hjälp|help)\b/i.test(trimmed)) {
    return { intent: 'question' };
  }
  return { intent: needs.length ? 'unclear' : 'unrelated' };
}

export async function handleTelegramAnswer(user: User, message: string): Promise<TelegramAnswerResult> {
  const prefs = parsePreferences(user.preferences_json);
  const needs: FieldNeed[] = prefs.apply_requests.map((r) => ({ key: r.key, label: r.label }));

  const waitpoint = await latestOpenQuestion(user.id);
  if (waitpoint?.prompt && typeof waitpoint.prompt === 'object') {
    const prompt = waitpoint.prompt as { missing?: { label?: string }[] };
    for (const m of prompt.missing ?? []) {
      const label = m.label?.trim();
      if (label && !needs.some((n) => n.label === label)) {
        needs.push({ key: slug(label), label });
      }
    }
  }

  const { intent, fields } = detectIntentAndFields(message, needs);
  const resolvedFields = fields?.length ? fields : deterministicAnswer(message, needs);

  if (intent === 'greeting') {
    return { intent, reply: 'Hej! Säg till om du vill ha status, köra fler ansökningar, eller svara på en väntande fråga.' };
  }

  if (intent === 'question') {
    return { intent, reply: 'Jag kan kolla status, lista senaste ansökningar, köa fler jobb, eller svara på en väntande fråga. Vad vill du göra?' };
  }

  if (intent === 'skip') {
    if (waitpoint) {
      return {
        intent,
        reply: 'Det blockerade steget kan inte hoppas över automatiskt. Avbryt den enskilda ansökan i Nexus om du inte vill svara.',
      };
    }
    return { intent, reply: 'Det finns inget aktivt steg att hoppa över just nu.' };
  }

  if (intent === 'unrelated' || intent === 'unclear') {
    return { intent, reply: 'Jag är inte säker på om det är ett svar på en väntande fråga. Om du vill svara på en blockerad fråga, upprepa bara svaret. Du kan också skriva "status" eller "hjälp".' };
  }

  if (!resolvedFields || resolvedFields.length === 0) {
    return { intent: 'unclear', reply: 'Jag kunde inte matcha ditt svar mot någon väntande fråga. Skriv svaret tydligt, eller skriv "hoppa över".' };
  }

  let requeued = 0;
  let savedFields = resolvedFields;
  if (waitpoint) {
    const res = await answerWaitpoint(
      user.id,
      waitpoint.id,
      resolvedFields.map((f) => ({ label: f.label, value: f.value, transient: TRANSIENT_ANSWER.test(f.label) })),
    );
    if (!res.ok) {
      return {
        intent: 'unclear',
        reply: 'Den väntande frågan är inte längre aktiv eller hör till ett äldre försök. Inget svar sparades.',
      };
    }
    requeued = res.requeued;
  } else {
    // A profile-only question has no side-effect task to resume, so the user's
    // explicit answer may be stored locally. Task-bound answers always use the
    // atomic service above.
    const persistentFields = resolvedFields.filter((field) => !TRANSIENT_ANSWER.test(field.label));
    if (persistentFields.length === 0) {
      return {
        intent: 'unclear',
        reply: 'Engångskoder och magic links tas bara emot för en aktiv, task-bunden fråga. Inget sparades.',
      };
    }
    savedFields = persistentFields;
    const answeredKeys = new Set(persistentFields.map((field) => field.key));
    await mutatePreferences(user.id, (latest) => {
      const profile = { ...latest.apply_profile };
      for (const field of persistentFields) profile[field.key] = field.value.slice(0, 300);
      const remainingRequests = latest.apply_requests.filter((request) => !answeredKeys.has(request.key));
      return sanitizePreferences({ apply_profile: profile, apply_requests: remainingRequests }, latest);
    });
    await Promise.all(persistentFields.map((field) => upsertCandidateAnswer({
      userId: user.id,
      question: field.label,
      answer: field.value.slice(0, 500),
      source: 'telegram_manual',
      verified: true,
      confidence: 1,
    })));
  }

  const savedLabels = savedFields.map((f) => f.label).join(', ');
  return {
    intent: 'answer',
    saved: savedFields.map((f) => f.label),
    requeued,
    reply: `Sparade: ${savedLabels}. ${requeued > 0 ? `Återköade ${requeued} jobb.` : ''}`.trim(),
  };
}

const GreetingSchema = z.object({ intent: z.literal('greeting') });
const SkipSchema = z.object({ intent: z.literal('skip') });
const QuestionSchema = z.object({ intent: z.literal('question') });
const AnswerSchema = z.object({
  intent: z.literal('answer'),
  fields: z.array(z.object({ label: z.string(), value: z.string() })),
});

export { GreetingSchema, SkipSchema, QuestionSchema, AnswerSchema };
