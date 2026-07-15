/**
 * Persistent memory for the Telegram agent. Facts learned during chat are stored
 * in the user's preferences JSON so they survive restarts and can be recalled
 * by label/topic in future conversations.
 */

import { prisma } from './db';
import { parsePreferences, sanitizePreferences } from './preferences';
import { mutatePreferences } from './preferences-store';
import { upsertCandidateFact } from './profile-memory';

export interface Fact {
  label: string;
  value: string;
  created_at: string;
}

function normalizeLabel(label: string): string {
  return label.toLowerCase().trim().replace(/\s+/g, ' ');
}

export async function rememberFact(userId: string, label: string, value: string): Promise<Fact> {
  const normalized = normalizeLabel(label);
  const fact: Fact = {
    label: label.trim().slice(0, 120),
    value: value.trim().slice(0, 2000),
    created_at: new Date().toISOString(),
  };
  await mutatePreferences(userId, (prefs) => {
    const facts = prefs.facts.filter((f) => normalizeLabel(f.label) !== normalized);
    facts.push(fact);
    return sanitizePreferences({ facts }, prefs);
  });
  await upsertCandidateFact({ userId, key: label, value, source: 'telegram_memory', verified: true, confidence: 1 });
  return fact;
}

export async function recallFacts(userId: string, query?: string): Promise<Fact[]> {
  const fresh = await prisma.user.findUniqueOrThrow({
    where: { id: userId },
    select: { preferences_json: true },
  });
  const prefs = parsePreferences(fresh.preferences_json);
  if (!query || !query.trim()) return prefs.facts.slice(-20);
  const q = normalizeLabel(query);
  return prefs.facts
    .filter((f) => normalizeLabel(f.label).includes(q) || normalizeLabel(f.value).includes(q))
    .slice(-20);
}
