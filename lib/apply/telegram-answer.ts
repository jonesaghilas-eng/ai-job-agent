/**
 * Interprets free-form Telegram replies so the user can answer pending profile
 * questions / waitpoints without leaving the chat. Uses a small LLM call to match
 * the message against the known missing fields, then persists the answer and
 * requeues any blocked jobs.
 */

import { z } from 'zod';
import { runObject } from '../ai';
import { resolveLlmForUser } from '../ai-tasks';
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

async function detectIntentAndFields(
  user: User,
  message: string,
  needs: FieldNeed[],
): Promise<{ intent: 'answer' | 'question' | 'skip' | 'greeting' | 'unrelated' | 'unclear'; fields?: { key: string; label: string; value: string }[] }> {
  const llm = await resolveLlmForUser(user);
  if (!llm || !llm.score.apiKey) {
    const fields = deterministicAnswer(message, needs);
    return fields.length ? { intent: 'answer', fields } : { intent: needs.length ? 'unclear' : 'unrelated' };
  }

  const prefs = parsePreferences(user.preferences_json);
  const facts = prefs.facts.slice(-10).map((f) => `${f.label}: ${f.value}`).join('\n');

  const intentSchema = z.object({
    intent: z.enum(['answer', 'question', 'skip', 'greeting', 'unrelated', 'unclear']),
    fields: z.array(z.object({ label: z.string(), value: z.string() })).default([]),
  });
  const system = [
    'Du tolkar användarens korta Telegram-meddelande i kontexten av en autonom jobbansökningsagent.',
    'Avgör avsikten och extrahera eventuella svar på efterfrågade fält. Svara alltid med giltig JSON.',
    'Möjliga avsikter: answer (användaren svarar på en eller flera frågor), question (ställer en fråga), skip (vill hoppa över/ignorera), greeting (hälsning), unrelated (inget med pågående ansökningar att göra), unclear (oklart).',
    'Om meddelandet innehåller ett svar, mappa det till exakta fältetiketter från listan. Varje fält ska ha en label (från listan) och ett value (användarens svar).',
    'Hämta inte fakta själv; relevanta minnen visas nedan.',
  ].join(' ');

  const prompt = [
    'Efterfrågade fält:',
    needs.length ? needs.map((n) => `- ${n.label}`).join('\n') : '(inga pågående frågor)',
    '',
    'Tidigare minnen (kan vara relevanta):',
    facts || '(inga)',
    '',
    `Användarens meddelande: "${message.slice(0, 1000)}"`,
    '',
    'Svara med JSON i detta format:',
    '{"intent": "answer|question|skip|greeting|unrelated|unclear", "fields": [{"label": "exakt fältetikett", "value": "användarens svar"}]}',
  ].join('\n');

  try {
    const { object: parsed } = await runObject(llm.score, {
      schema: intentSchema,
      system,
      prompt,
      tags: ['telegram_answer'],
      budget: { runId: `telegram:${user.id}`, node: 'TELEGRAM_ANSWER', maxUsd: 0.005 },
    });

    const intent = ['answer', 'question', 'skip', 'greeting', 'unrelated', 'unclear'].includes(parsed.intent)
      ? (parsed.intent as TelegramAnswerResult['intent'])
      : 'unclear';

    const fields = Array.isArray(parsed.fields)
      ? parsed.fields.flatMap((field: { label?: unknown; value?: unknown }) => {
          if (typeof field.label !== 'string' || typeof field.value !== 'string') return [];
          const label = field.label.trim();
          const need = needs.find((candidate) =>
            candidate.label.toLowerCase() === label.toLowerCase() || slug(candidate.label) === slug(label));
          return need ? [{ key: need.key, label: need.label, value: field.value.trim() }] : [];
        })
      : [];

    return { intent, fields };
  } catch {
    return { intent: 'unclear' };
  }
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

  const { intent, fields } = await detectIntentAndFields(user, message, needs);
  const resolvedFields = fields?.length ? fields : deterministicAnswer(message, needs);

  if (intent === 'greeting') {
    return { intent, reply: 'Hej! Säg till om du vill ha status, köra fler ansökningar, eller svara på en väntande fråga.' };
  }

  if (intent === 'question') {
    return { intent, reply: 'Jag kan kolla status, lista senaste ansökningar, köa fler jobb, eller svara på en väntande fråga. Vad vill du göra?' };
  }

  if (intent === 'skip') {
    if (waitpoint) {
      await answerWaitpoint(user.id, waitpoint.id, []);
      return { intent, reply: 'Okej, jag hoppade över det steget. Fortsätter med nästa jobb.' };
    }
    return { intent, reply: 'Det finns inget aktivt steg att hoppa över just nu.' };
  }

  if (intent === 'unrelated' || intent === 'unclear') {
    return { intent, reply: 'Jag är inte säker på om det är ett svar på en väntande fråga. Om du vill svara på en blockerad fråga, upprepa bara svaret. Du kan också skriva "status" eller "hjälp".' };
  }

  if (!resolvedFields || resolvedFields.length === 0) {
    return { intent: 'unclear', reply: 'Jag kunde inte matcha ditt svar mot någon väntande fråga. Skriv svaret tydligt, eller skriv "hoppa över".' };
  }

  // Persist reusable answers to the profile first, then resolve the waitpoint if any.
  const persistentFields = resolvedFields.filter((field) => !TRANSIENT_ANSWER.test(field.label));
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
    source: 'telegram',
    verified: true,
    confidence: 1,
  })));

  let requeued = 0;
  if (waitpoint) {
    const res = await answerWaitpoint(
      user.id,
      waitpoint.id,
      resolvedFields.map((f) => ({ label: f.label, value: f.value, transient: TRANSIENT_ANSWER.test(f.label) })),
    );
    requeued = res.requeued;
  }

  const savedLabels = resolvedFields.map((f) => f.label).join(', ');
  return {
    intent: 'answer',
    saved: resolvedFields.map((f) => f.label),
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
