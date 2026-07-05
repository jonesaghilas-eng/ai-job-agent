import { generateText, tool, stepCountIs } from 'ai';
import { createDeepSeek } from '@ai-sdk/deepseek';
import { z } from 'zod';
import { prisma } from './db';
import { resolveLlmForUser } from './ai-tasks';
import { parsePreferences, sanitizePreferences } from './preferences';
import { answerWaitpoint, latestOpenQuestion } from './apply/answer-waitpoint';
import type { User } from '@prisma/client';

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9åäö]+/g, '_').replace(/^_|_$/g, '').slice(0, 40);

/**
 * The Telegram AI agent — a free-form assistant over the whole platform. DeepSeek
 * (the user's own key) reasons about her message and calls real tools: status,
 * recent applications, apply to more, answer a blocker, read/update her profile.
 * Runs in the webhook; returns the reply text to send back.
 */
export async function runTelegramAgent(user: User, message: string): Promise<string> {
  const llm = await resolveLlmForUser(user);
  if (!llm || llm.score.provider !== 'deepseek' || !llm.score.apiKey) {
    return 'Jag saknar en DeepSeek-nyckel för att kunna resonera fritt. Lägg till din nyckel i appen, så kan jag svara på allt här.';
  }
  const deepseek = createDeepSeek({ apiKey: llm.score.apiKey, baseURL: 'https://api.deepseek.com/v1' });
  const modelName = (llm.score.model || 'deepseek/deepseek-chat').replace(/^deepseek\//, '') || 'deepseek-chat';

  const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0);

  const tools = {
    get_status: tool({
      description: 'Aktuell status: hur många jobb som skickats (idag/totalt), står i kö, körs nu, är osäkra, eller väntar på användaren.',
      inputSchema: z.object({}),
      execute: async () => {
        const [appliedToday, appliedTotal, queued, running, blocked, unverified, scored] = await Promise.all([
          prisma.job.count({ where: { user_id: user.id, status: 'APPLIED', updated_at: { gte: dayStart } } }),
          prisma.job.count({ where: { user_id: user.id, status: 'APPLIED' } }),
          prisma.applyTask.count({ where: { user_id: user.id, status: { in: ['QUEUED', 'RETRY_SCHEDULED'] } } }),
          prisma.applyTask.count({ where: { user_id: user.id, status: 'BROWSER_RUNNING' } }),
          prisma.waitpoint.count({ where: { user_id: user.id, status: 'OPEN', kind: { not: 'CONFIRM_SUBMIT' } } }),
          prisma.applyTask.count({ where: { user_id: user.id, status: 'SUBMIT_UNVERIFIED' } }),
          prisma.job.count({ where: { user_id: user.id, status: 'SCORED' } }),
        ]);
        return { appliedToday, appliedTotal, queued, running, blocked, unverified, scoredNotYetApplied: scored };
      },
    }),
    list_recent_applications: tool({
      description: 'Lista de senaste jobben agenten arbetat med och deras status.',
      inputSchema: z.object({ limit: z.number().min(1).max(20).default(8) }),
      execute: async ({ limit }) => {
        const jobs = await prisma.job.findMany({
          where: { user_id: user.id, status: { in: ['APPLIED', 'SUBMIT_UNVERIFIED', 'APPROVED', 'FAILED'] } },
          orderBy: { updated_at: 'desc' }, take: limit,
          select: { title: true, company: true, status: true },
        });
        return jobs.map((j) => ({ title: j.title, company: j.company, status: j.status }));
      },
    }),
    apply_to_more: tool({
      description: 'Godkänn och köa de N högst rankade jobben som ännu inte sökts, så agenten ansöker till dem.',
      inputSchema: z.object({ count: z.number().min(1).max(50).default(10) }),
      execute: async ({ count }) => {
        const jobs = await prisma.job.findMany({
          where: { user_id: user.id, status: 'SCORED', apply_method: { in: ['FORM', 'EXTERNAL'] }, apply_target: { not: null } },
          orderBy: { score: 'desc' }, take: count, select: { id: true },
        });
        if (jobs.length === 0) return { approved: 0, note: 'Inga poängsatta jobb med ansökningsformulär att köa just nu.' };
        await prisma.job.updateMany({ where: { id: { in: jobs.map((j) => j.id) } }, data: { status: 'APPROVED' } });
        return { approved: jobs.length };
      },
    }),
    answer_current_blocker: tool({
      description: 'Om ett jobb väntar på ett svar (t.ex. verifieringskod eller saknad uppgift), skicka användarens svar så jobbet körs om.',
      inputSchema: z.object({ value: z.string().min(1) }),
      execute: async ({ value }) => {
        const wp = await latestOpenQuestion(user.id);
        if (!wp) return { answered: false, note: 'Inget väntar på svar just nu.' };
        const prompt = wp.prompt && typeof wp.prompt === 'object' ? wp.prompt as { missing?: { label?: string }[] } : {};
        const label = prompt.missing?.[0]?.label || 'Svar';
        const res = await answerWaitpoint(user.id, wp.id, [{ label, value }]);
        return { answered: res.ok, requeued: res.requeued };
      },
    }),
    get_profile: tool({
      description: 'Läs användarens sparade ansökningsinfo (telefon, adress, lön, m.m.) och söktermer.',
      inputSchema: z.object({}),
      execute: async () => {
        const fresh = await prisma.user.findUniqueOrThrow({ where: { id: user.id }, select: { preferences_json: true, name: true } });
        const p = parsePreferences(fresh.preferences_json);
        return { name: fresh.name, searchTerms: p.queries, applicationInfo: p.apply_profile, phone: p.apply_phone };
      },
    }),
    list_pending_questions: tool({
      description: 'Vilka uppgifter agenten saknar och har bett om (så du kan fråga användaren om dem).',
      inputSchema: z.object({}),
      execute: async () => {
        const fresh = await prisma.user.findUniqueOrThrow({ where: { id: user.id }, select: { preferences_json: true } });
        return { pending: parsePreferences(fresh.preferences_json).apply_requests.map((r) => r.label) };
      },
    }),
    save_profile_fact: tool({
      description: 'Spara en uppgift agenten saknat, rensa frågan, och återköa jobb som väntade på den. Återanvänds i alla framtida ansökningar.',
      inputSchema: z.object({ label: z.string().min(1), value: z.string().min(1) }),
      execute: async ({ label, value }) => {
        const fresh = await prisma.user.findUniqueOrThrow({ where: { id: user.id }, select: { preferences_json: true } });
        const prefs = parsePreferences(fresh.preferences_json);
        const key = slug(label);
        const profile = { ...prefs.apply_profile, [key]: value.slice(0, 300) };
        // Clear any pending request this answers (match on key or a fuzzy label match).
        const requests = prefs.apply_requests.filter((r) => r.key !== key && slug(r.label) !== key && !r.label.toLowerCase().includes(label.toLowerCase()));
        const patch: Record<string, unknown> = { apply_profile: profile, apply_requests: requests };
        if (/telefon|mobil|phone/i.test(label)) patch.apply_phone = value.slice(0, 40);
        await prisma.user.update({ where: { id: user.id }, data: { preferences_json: JSON.stringify(sanitizePreferences(patch, prefs)) } });
        // Requeue jobs that stopped for a missing required field — the new info may unblock them.
        const requeued = await prisma.applyTask.updateMany({
          where: { user_id: user.id, status: { in: ['BLOCKED_HUMAN', 'FAILED', 'SUBMIT_UNVERIFIED'] }, phase: { contains: 'MISSING' } },
          data: { status: 'QUEUED', phase: 'PROFILE_UPDATED_RETRY', attempt_count: 0, next_attempt_at: new Date(), lease_until: null, worker_id: null, last_error: null },
        }).catch(() => ({ count: 0 }));
        return { saved: label, clearedRequest: prefs.apply_requests.length - requests.length, requeuedJobs: requeued.count };
      },
    }),
    full_report: tool({
      description: 'En detaljerad rapport: skickade jobb (med företag), osäkra, väntande frågor, blockers och vad som behövs härnäst.',
      inputSchema: z.object({}),
      execute: async () => {
        const [applied, unverified, prefsRow] = await Promise.all([
          prisma.job.findMany({ where: { user_id: user.id, status: 'APPLIED' }, orderBy: { updated_at: 'desc' }, take: 25, select: { title: true, company: true } }),
          prisma.job.findMany({ where: { user_id: user.id, status: 'SUBMIT_UNVERIFIED' }, take: 25, select: { title: true, company: true } }),
          prisma.user.findUniqueOrThrow({ where: { id: user.id }, select: { preferences_json: true } }),
        ]);
        const prefs = parsePreferences(prefsRow.preferences_json);
        return {
          appliedCount: applied.length,
          applied: applied.map((j) => `${j.title} · ${j.company}`),
          unverifiedCount: unverified.length,
          unverified: unverified.map((j) => `${j.title} · ${j.company}`),
          pendingQuestions: prefs.apply_requests.map((r) => r.label),
          searchTerms: prefs.queries,
        };
      },
    }),
    set_search_terms: tool({
      description: 'Uppdatera vilka roller agenten söker efter (t.ex. "säljare i Göteborg"). Nästa sökning använder dem.',
      inputSchema: z.object({ terms: z.array(z.string()).min(1).max(10) }),
      execute: async ({ terms }) => {
        const fresh = await prisma.user.findUniqueOrThrow({ where: { id: user.id }, select: { preferences_json: true } });
        const prefs = parsePreferences(fresh.preferences_json);
        await prisma.user.update({ where: { id: user.id }, data: { preferences_json: JSON.stringify(sanitizePreferences({ queries: terms }, prefs)) } });
        return { searchTerms: terms };
      },
    }),
  };

  const system = [
    'Du är Nexus — en vänlig, extremt kompetent AI-assistent som hjälper användaren med hennes autonoma jobbansökningsagent, via Telegram på svenska.',
    'Du kan svara på ALLT om plattformen och FAKTISKT utföra saker genom dina verktyg: kolla status, lista senaste ansökningar, köa fler ansökningar, svara på blockerade frågor, samt läsa och uppdatera hennes profil/söktermer.',
    'Så funkar agenten (använd för att svara på frågor): den söker jobb, poängsätter mot CV, fyller formulär och skickar automatiskt; login-portaler (Workday) kräver att hon kopplar sin session via tillägget; Gmail-läsning ger auto-2FA och kvittoverifiering; osäkra ansökningar kollas mot kvittomejl.',
    'Anropa alltid rätt verktyg innan du påstår en siffra eller ett faktum om hennes jobb — gissa aldrig status.',
    'Var kortfattad och naturlig (detta är en chatt). Bekräfta åtgärder du utfört. Om något kräver hennes egen inloggning (BankID, portal-session), förklara vad hon ska göra.',
    'Om hon skickar något som ser ut som ett svar på en väntande fråga (t.ex. en kod eller en uppgift), använd answer_current_blocker.',
  ].join(' ');

  try {
    const { text } = await generateText({
      model: deepseek(modelName),
      system,
      prompt: message,
      tools,
      stopWhen: stepCountIs(6),
    });
    return text || 'Klart.';
  } catch (e) {
    return `Något gick fel när jag tänkte: ${e instanceof Error ? e.message : 'okänt fel'}. Försök igen eller fråga på ett annat sätt.`;
  }
}
