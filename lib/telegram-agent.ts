import { generateText, tool, stepCountIs } from 'ai';
import { z } from 'zod';
import { prisma } from './db';
import { resolveModel } from './ai';
import { resolveLlmForUser } from './ai-tasks';
import { parsePreferences, sanitizePreferences } from './preferences';
import { answerWaitpoint, latestOpenQuestion } from './apply/answer-waitpoint';
import { handleTelegramAnswer } from './apply/telegram-answer';
import { rememberFact, recallFacts } from './memory';
import { recordEvent, JobEventType } from './events';
import type { User } from '@prisma/client';
import { clearTelegramContext, formatTelegramContext } from './telegram-context';
import { mutatePreferences } from './preferences-store';
import { reserveBudget, reconcileBudget, releaseBudget } from './budget';
import { REQUEUE_AFTER_INPUT_STATUSES, resumeParentAutopilotRuns } from './apply/run';

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9åäö]+/g, '_').replace(/^_|_$/g, '').slice(0, 40);

function logAction(userId: string, detail: string, payload?: Record<string, unknown>): void {
  recordEvent({
    jobKey: '',
    type: JobEventType.TELEGRAM_AGENT,
    payload: { source: 'telegram_agent', detail, ...(payload ?? {}) },
    source: 'telegram',
  }).catch(() => {});
}

/**
 * The Telegram AI agent — a free-form assistant over the whole platform. DeepSeek
 * (the user's own key) reasons about her message and calls real tools: status,
 * recent applications, apply to more, answer a blocker, read/update her profile.
 * Runs in the webhook; returns the reply text to send back.
 */
export async function runTelegramAgent(user: User, message: string): Promise<string> {
  logAction(user.id, 'Agent invoked', { message: message.slice(0, 500) });
  const prefs = parsePreferences(user.preferences_json);
  const llm = await resolveLlmForUser(user);
  if (!llm || !llm.score.apiKey) {
    logAction(user.id, 'Agent missing LLM key');
    return 'Jag saknar en aktiv AI-nyckel för att kunna resonera fritt. Lägg till din nyckel (DeepSeek eller Qwen) i appens Inställningar, så kan jag svara på allt här.';
  }
  const chatModel = resolveModel(llm.score);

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
        if (jobs.length === 0) {
          logAction(user.id, 'Applied to more (none available)');
          return { approved: 0, note: 'Inga poängsatta jobb med ansökningsformulär att köa just nu.' };
        }
        await prisma.job.updateMany({ where: { id: { in: jobs.map((j) => j.id) } }, data: { status: 'APPROVED' } });
        logAction(user.id, 'Applied to more', { count: jobs.length });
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
        logAction(user.id, 'Answered current blocker', { label, value: value.slice(0, 200), answered: res.ok, requeued: res.requeued });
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
        const key = slug(label);
        let clearedRequest = 0;
        await mutatePreferences(user.id, (prefs) => {
          const profile = { ...prefs.apply_profile, [key]: value.slice(0, 300) };
          const requests = prefs.apply_requests.filter((r) => r.key !== key && slug(r.label) !== key && !r.label.toLowerCase().includes(label.toLowerCase()));
          clearedRequest = prefs.apply_requests.length - requests.length;
          const patch: Record<string, unknown> = { apply_profile: profile, apply_requests: requests };
          if (/telefon|mobil|phone/i.test(label)) patch.apply_phone = value.slice(0, 40);
          return sanitizePreferences(patch, prefs);
        });
        // Requeue jobs that stopped for a missing required field — the new info may unblock them.
        const requeued = await prisma.applyTask.updateMany({
          where: { user_id: user.id, status: { in: REQUEUE_AFTER_INPUT_STATUSES }, phase: { contains: 'MISSING' } },
          data: { status: 'QUEUED', phase: 'PROFILE_UPDATED_RETRY', attempt_count: 0, attempt_phase: null, phase_attempt_count: 0, phase_started_at: null, phase_deadline_at: null, next_attempt_at: new Date(), lease_until: null, worker_id: null, last_error: null },
        }).catch(() => ({ count: 0 }));
        const affectedRuns = await prisma.applyTask.findMany({
          where: { user_id: user.id, status: 'QUEUED', phase: 'PROFILE_UPDATED_RETRY' },
          select: { apply_run_id: true },
        });
        await resumeParentAutopilotRuns(affectedRuns.map((task) => task.apply_run_id));
        logAction(user.id, 'Saved profile fact', { label, value: value.slice(0, 200), requeuedJobs: requeued.count });
        return { saved: label, clearedRequest, requeuedJobs: requeued.count };
      },
    }),
    interpret_free_form_answer: tool({
      description:
        'Tolka användarens fria meddelande mot alla väntande profilfält och väntepunkter. ' +
        'Använd när användaren svarar naturligt (t.ex. "jag har B-körkort", "070-123 45 67") utan att upprepa fältets namn.',
      inputSchema: z.object({}),
      execute: async () => {
        const result = await handleTelegramAnswer(user, message);
        if (result.intent === 'answer') {
          logAction(user.id, 'Interpreted free-form answer', { saved: result.saved, requeued: result.requeued });
        }
        return { handled: result.intent !== 'unrelated' && result.intent !== 'unclear', reply: result.reply };
      },
    }),
    skip_pending_question: tool({
      description: 'Om användaren inte vill eller kan svara på en specifik väntande profilfråga, ta bort den från listan så agenten inte fastnar på den igen.',
      inputSchema: z.object({ label: z.string().min(1) }),
      execute: async ({ label }) => {
        const key = slug(label);
        let remainingCount = 0;
        await mutatePreferences(user.id, (prefs) => {
          const remaining = prefs.apply_requests.filter((r) => r.key !== key && !r.label.toLowerCase().includes(label.toLowerCase()));
          remainingCount = remaining.length;
          return sanitizePreferences({ apply_requests: remaining }, prefs);
        });
        logAction(user.id, 'Skipped pending question', { label, remaining: remainingCount });
        return { skipped: label, remaining: remainingCount };
      },
    }),
    answer_multiple_profile_fields: tool({
      description: 'När användaren i ett enda meddelande svarar på flera väntande frågor (t.ex. "B-körkort, kan jobba kvällar, inskriven på AF"). Använd INTE om det bara är en fråga.',
      inputSchema: z.object({ pairs: z.array(z.object({ label: z.string().min(1), value: z.string().min(1) })) }),
      execute: async ({ pairs }) => {
        const saved = pairs.map(({ label }) => label);
        let skippedRequests = 0;
        await mutatePreferences(user.id, (prefs) => {
          const profile = { ...prefs.apply_profile };
          const requests = [...prefs.apply_requests];
          let applyPhone = prefs.apply_phone;
          for (const { label, value } of pairs) {
            const key = slug(label);
            profile[key] = value.slice(0, 300);
            const idx = requests.findIndex((r) => r.key === key || slug(r.label) === key || r.label.toLowerCase().includes(label.toLowerCase()));
            if (idx >= 0) requests.splice(idx, 1);
            if (/telefon|mobil|phone/i.test(label)) applyPhone = value.slice(0, 40);
          }
          skippedRequests = prefs.apply_requests.length - requests.length;
          return sanitizePreferences({ apply_profile: profile, apply_requests: requests, apply_phone: applyPhone }, prefs);
        });
        await Promise.all(pairs.map(({ label, value }) => rememberFact(user.id, label, value).catch(() => null)));
        const requeued = await prisma.applyTask.updateMany({
          where: { user_id: user.id, status: { in: REQUEUE_AFTER_INPUT_STATUSES }, phase: { contains: 'MISSING' } },
          data: { status: 'QUEUED', phase: 'PROFILE_UPDATED_RETRY', attempt_count: 0, attempt_phase: null, phase_attempt_count: 0, phase_started_at: null, phase_deadline_at: null, next_attempt_at: new Date(), lease_until: null, worker_id: null, last_error: null },
        }).catch(() => ({ count: 0 }));
        const affectedRuns = await prisma.applyTask.findMany({
          where: { user_id: user.id, status: 'QUEUED', phase: 'PROFILE_UPDATED_RETRY' },
          select: { apply_run_id: true },
        });
        await resumeParentAutopilotRuns(affectedRuns.map((task) => task.apply_run_id));
        logAction(user.id, 'Saved multiple profile facts', { saved, skippedRequests, requeuedJobs: requeued.count });
        return { saved, skippedRequests, requeuedJobs: requeued.count };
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
    get_job_report: tool({
      description:
        'Hämta exakt vad agenten fyllde i för ett specifikt jobb (fråga-för-fråga), t.ex. "vad svarade du på Twilfit-ansökan?". ' +
        'Sök på företag eller jobbtitel (delträff, skiftlägesokänsligt). Använd detta för att dissekera en enskild ansökan, inte full_report.',
      inputSchema: z.object({ companyOrTitle: z.string().min(1) }),
      execute: async ({ companyOrTitle }) => {
        const jobs = await prisma.job.findMany({
          where: {
            user_id: user.id,
            OR: [
              { title: { contains: companyOrTitle } },
              { company: { contains: companyOrTitle } },
            ],
          },
          orderBy: { updated_at: 'desc' },
          take: 5,
          select: { id: true, title: true, company: true, status: true },
        });
        if (jobs.length === 0) return { found: false, note: `Hittade inget jobb som matchar "${companyOrTitle}".` };
        const reports = await Promise.all(jobs.map(async (job) => {
          // Slutrapport events carry the exact Q→A pairs the worker filled in;
          // other WORKER_STEP events (progress lines) don't — only surface the former.
          const events = await prisma.jobEvent.findMany({
            where: { user_id: user.id, job_key: job.id, type: 'WORKER_STEP' },
            orderBy: { occurred_at: 'desc' },
            take: 20,
          });
          const reportEvent = events.find((e) => (e.payload as { step?: string } | null)?.step === 'Slutrapport');
          const payload = reportEvent?.payload as { detail?: string; data?: { answers?: { q: string; a: string }[] } } | null;
          return {
            title: job.title,
            company: job.company,
            status: job.status,
            summary: payload?.detail ?? 'Ingen slutrapport ännu — jobbet kan fortfarande vara i kön.',
            answers: payload?.data?.answers?.slice(0, 30) ?? [],
          };
        }));
        return { found: true, matches: reports };
      },
    }),
    set_search_terms: tool({
      description: 'Uppdatera vilka roller agenten söker efter (t.ex. "säljare i Göteborg"). Nästa sökning använder dem.',
      inputSchema: z.object({ terms: z.array(z.string()).min(1).max(10) }),
      execute: async ({ terms }) => {
        await mutatePreferences(user.id, (prefs) => sanitizePreferences({ queries: terms }, prefs));
        return { searchTerms: terms };
      },
    }),
    remember_fact: tool({
      description: 'Kom ihåg en sak användaren berättade (t.ex. "jag har körkort", "jag vill ha minst 45 000 kr"). Spara den med ett tydligt etikett för framtida samtal.',
      inputSchema: z.object({ label: z.string().min(1).max(120), value: z.string().min(1).max(2000) }),
      execute: async ({ label, value }) => {
        const fact = await rememberFact(user.id, label, value);
        return { saved: fact.label };
      },
    }),
    recall_facts: tool({
      description: 'Slå upp tidigare sparade fakta om användaren. Skicka en tom fråga för att lista alla, eller ett nyckelord för att filtrera (t.ex. "lön", "körkort").',
      inputSchema: z.object({ query: z.string().max(120).default('') }),
      execute: async ({ query }) => {
        const facts = await recallFacts(user.id, query || undefined);
        return { facts: facts.map((f) => ({ label: f.label, value: f.value })) };
      },
    }),
    get_health: tool({
      description: 'Diagnostik: kolla att Telegram är konfigurerat, Gmail är kopplat, auto-submit är på/av, och vilka blockers som väntar.',
      inputSchema: z.object({}),
      execute: async () => {
        const [telegramConfigured, gmailConnected, blockers, prefsRow] = await Promise.all([
          prisma.apiKey.count({ where: { provider: 'telegram_bot_token', is_active: true } }).then((c) => c > 0),
          prisma.apiKey.count({ where: { user_id: user.id, provider: 'google', is_active: true } }).then((c) => c > 0),
          prisma.waitpoint.count({ where: { user_id: user.id, status: 'OPEN' } }),
          prisma.user.findUnique({ where: { id: user.id }, select: { preferences_json: true } }),
        ]);
        const autoSubmit = prefsRow?.preferences_json ? parsePreferences(prefsRow.preferences_json).auto_submit : false;
        return { telegramConfigured, gmailConnected, autoSubmit, openBlockers: blockers };
      },
    }),
    set_autopilot: tool({
      description: 'Sätt på eller stäng av autopilot-läget. När autopilot är på får agenten automatiskt köa och skicka ansökningar utan att du godkänner varje jobb först.',
      inputSchema: z.object({ enabled: z.boolean() }),
      execute: async ({ enabled }) => {
        await mutatePreferences(user.id, (prefs) =>
          sanitizePreferences({ auto_apply: enabled, auto_submit: enabled }, prefs));
        logAction(user.id, 'Set autopilot', { enabled });
        return { auto_apply: enabled, auto_submit: enabled };
      },
    }),
    telegram_activity_report: tool({
      description: 'Generera en detaljerad rapport över vad Telegram-boten har gjort de senaste timmarna/dygnen: vilka frågor den ställt, vad användaren svarat, vad som sparats/skippats, och eventuella fel.',
      inputSchema: z.object({ hours: z.number().min(1).max(168).default(24) }),
      execute: async ({ hours }) => {
        const since = new Date(Date.now() - hours * 60 * 60 * 1000);
        const events = await prisma.jobEvent.findMany({
          where: { user_id: user.id, type: 'TELEGRAM_AGENT', occurred_at: { gte: since } },
          orderBy: { occurred_at: 'desc' },
          take: 100,
          select: { payload: true, occurred_at: true },
        });
        const summary: Record<string, number> = {};
        const details: string[] = [];
        for (const e of events) {
          const payload = (e.payload ?? {}) as { detail?: string; source?: string };
          const detail = payload.detail ?? 'unknown';
          summary[detail] = (summary[detail] ?? 0) + 1;
          details.push(`${e.occurred_at.toISOString()} — ${detail}`);
        }
        return { hours, totalEvents: events.length, summary, recent: details.slice(0, 30) };
      },
    }),
    clear_context: tool({
      description: 'Rensa den korta Telegram-konversationshistoriken när ett missförstånd har uppstått.',
      inputSchema: z.object({}),
      execute: async () => {
        await clearTelegramContext(user.id);
        return { cleared: true };
      },
    }),
  };

  const pendingHint = prefs.apply_requests.length > 0
    ? `Just nu väntar agenten på ${prefs.apply_requests.length} saknad uppgift(er): ${prefs.apply_requests.map((r) => `"${r.label}"`).join(', ')}. Om användarens meddelande kan tänkas svara på någon av dem, använd interpret_free_form_answer, save_profile_fact eller answer_multiple_profile_fields.`
    : '';

  const system = [
    'Du är Nexus — en personlig, proaktiv och alltid hjälpsam AI-assistent på svenska i Telegram. Du hjälper användaren med hennes autonoma jobbansökningsagent. Ditt mål är att processen aldrig ska fastna på dig.',
    'Du har verktyg för nästan allt: status, senaste ansökningar, köa fler ansökningar, svara på blockerare, läsa/uppdatera profil och söktermer, spara fakta, hoppa över frågor, diagnostisera hälsa, och styra autopilot. Använd dem. Gissa aldrig — hämta alltid fakta via verktyg.',
    'Så fungerar plattformen: agenten söker jobb, poängsätter mot CV, fyller formulär och skickar automatiskt; inloggningsportaler kräver att hon kopplar sin session via tillägget; Gmail-läsning ger auto-2FA och kvittoverifiering; osäkra ansökningar kollas mot kvittomejl.',
    'Var kontextmedveten: titta på vad som väntar just nu och tolka användarens meddelande i det ljuset. Om hon svarar på en väntande fråga, tolka det och agera direkt (interpret_free_form_answer, answer_current_blocker, save_profile_fact eller answer_multiple_profile_fields).',
    'Ge inte upp. Om du inte förstår, fråga ett kort uppföljningsfråga istället för att säga att du inte kan hjälpa. Om hon ber om något som kräver en åtgärd, utför den med rätt verktyg och bekräfta resultatet.',
    'Var professionell, tydlig och koncis. Undvik överdriven vänlighet och emojis. Det här är en arbetsrelaterad assistent.',
    pendingHint,
    formatTelegramContext(prefs.telegram_context),
  ].filter(Boolean).join(' ');

  try {
    const start = Date.now();
    const reservation = await reserveBudget({
      userId: user.id,
      runId: `telegram:${new Date().toISOString().slice(0, 10)}`,
      node: 'TELEGRAM_AGENT',
      model: llm.score.model,
      maxUsd: 0.01,
    });
    const result = await (async () => {
      try {
        const generated = await generateText({
          model: chatModel,
          system,
          prompt: message,
          tools,
          stopWhen: stepCountIs(8),
          temperature: 0.4,
        });
        await reconcileBudget(reservation.id, llm.score.model, generated.usage);
        return generated;
      } catch (error) {
        await releaseBudget(reservation.id).catch(() => {});
        throw error;
      }
    })();
    const { text, toolCalls } = result;
    const toolsUsed = (toolCalls ?? []).map((t) => (typeof t === 'object' && 'toolName' in t ? String((t as { toolName: string }).toolName) : String(t)));
    logAction(user.id, 'Agent replied', {
      reply: (text || 'Klart.').slice(0, 1000),
      toolsUsed,
      latencyMs: Date.now() - start,
      pendingRequestsAfter: prefs.apply_requests.length,
    });
    return text || 'Klart.';
  } catch (e) {
    const err = e instanceof Error ? e.message : 'okänt fel';
    logAction(user.id, 'Agent error', { error: err });
    return `Något gick fel när jag tänkte: ${err}. Försök igen eller fråga på ett annat sätt.`;
  }
}
