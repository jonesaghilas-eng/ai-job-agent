import type { User } from '@prisma/client';
import { prisma } from './db';
import { parsePreferences, sanitizePreferences } from './preferences';
import { mutatePreferences } from './preferences-store';
import { latestOpenQuestion } from './apply/answer-waitpoint';
import { handleTelegramAnswer } from './apply/telegram-answer';
import { recordEvent, JobEventType } from './events';

function logAction(userId: string, detail: string, payload?: Record<string, unknown>): void {
  recordEvent({
    jobKey: '',
    type: JobEventType.TELEGRAM_AGENT,
    payload: { source: 'telegram_agent_local', detail, ...(payload ?? {}) },
    source: 'telegram',
  }).catch(() => {});
  void userId;
}

function isStatus(message: string): boolean {
  return /^(status|\/status|hur går det|vad är status)[?!. ]*$/i.test(message.trim());
}

function isPending(message: string): boolean {
  return /^(\/pending|pending|vad väntar på mig|vad behöver du)[?!. ]*$/i.test(message.trim());
}

function isPause(message: string): boolean {
  return /^(pausa|pause|stopp|stoppa|stäng av autopilot|\/pause)[?!. ]*$/i.test(message.trim());
}

function isRecent(message: string): boolean {
  return /^(senaste|senaste ansökningar|vad har sökts|visa ansökningar|rapport)[?!. ]*$/i.test(message.trim());
}

/**
 * Telegram is a narrow, local control and waitpoint channel in v1. Candidate
 * answers are interpreted by the deterministic waitpoint handler before this
 * function. No free-form message, profile value or tool result is sent to an
 * external model, which removes an unbounded cost path and a PII egress path.
 */
export async function runTelegramAgent(user: User, message: string): Promise<string> {
  logAction(user.id, 'Command received', {
    messageLength: message.length,
    command: /^\s*\/[a-z]+/i.exec(message)?.[0] ?? null,
  });

  const prefs = parsePreferences(user.preferences_json);
  const pendingQuestion = await latestOpenQuestion(user.id);
  if (pendingQuestion || prefs.apply_requests.length > 0) {
    const local = await handleTelegramAnswer(user, message);
    if (local.intent !== 'unrelated' && local.intent !== 'unclear') return local.reply;
  }

  if (isStatus(message)) {
    const [queued, running, blocked, verified, uncertain] = await Promise.all([
      prisma.applyTask.count({ where: { user_id: user.id, status: { in: ['QUEUED', 'RETRY_SCHEDULED'] } } }),
      prisma.applyTask.count({ where: { user_id: user.id, status: 'BROWSER_RUNNING' } }),
      prisma.waitpoint.count({ where: { user_id: user.id, status: 'OPEN' } }),
      prisma.applyTask.count({ where: { user_id: user.id, status: 'SUBMITTED_VERIFIED' } }),
      prisma.applyTask.count({ where: { user_id: user.id, status: { in: ['SUBMIT_UNVERIFIED', 'UNKNOWN_EXTERNAL_STATE'] } } }),
    ]);
    return `Status: ${queued} i kö, ${running} körs, ${blocked} väntar på svar, ${verified} är verifierat skickade och ${uncertain} kräver kontroll.`;
  }

  if (isPending(message)) {
    const [waitpoints, current] = await Promise.all([
      prisma.waitpoint.findMany({
        where: { user_id: user.id, status: 'OPEN' },
        orderBy: { created_at: 'asc' },
        take: 10,
        select: { prompt: true },
      }),
      prisma.user.findUnique({ where: { id: user.id }, select: { preferences_json: true } }),
    ]);
    const currentPrefs = parsePreferences(current?.preferences_json ?? '');
    const labels = [
      ...currentPrefs.apply_requests.map((request) => request.label),
      ...waitpoints.map((waitpoint) => {
        const prompt = waitpoint.prompt && typeof waitpoint.prompt === 'object' && !Array.isArray(waitpoint.prompt)
          ? waitpoint.prompt as { summary?: string; missing?: Array<{ label?: string }> }
          : {};
        return prompt.missing?.[0]?.label || prompt.summary || 'En ansökan väntar på ditt svar';
      }),
    ].filter(Boolean).slice(0, 10);
    return labels.length
      ? `Det här väntar på dig:\n${labels.map((label) => `• ${label}`).join('\n')}`
      : 'Ingenting väntar på dig just nu.';
  }

  if (isPause(message)) {
    await mutatePreferences(user.id, (current) => sanitizePreferences({
      autonomy_enabled: false,
      autonomy_mode: 'OFF',
      autonomy_paused: true,
      auto_apply: false,
      auto_submit: false,
      submit_consent_version: '',
    }, current));
    logAction(user.id, 'Autonomy paused');
    return 'Autopilot är pausad. Den kan bara aktiveras igen i Nexus säkerhetsinställningar.';
  }

  if (isRecent(message)) {
    const jobs = await prisma.job.findMany({
      where: { user_id: user.id, status: { in: ['APPLIED', 'SUBMIT_UNVERIFIED', 'APPROVED', 'FAILED', 'DRAFTED'] } },
      orderBy: { updated_at: 'desc' },
      take: 8,
      select: { title: true, company: true, status: true },
    });
    return jobs.length
      ? `Senaste arbetet:\n${jobs.map((job) => `• ${job.title} · ${job.company} — ${job.status}`).join('\n')}`
      : 'Det finns inga nyligen bearbetade ansökningar ännu.';
  }

  if (/^(hej|hejsan|hallå|hello|hi|hjälp|help|\/help)[?!. ]*$/i.test(message.trim())) {
    return 'Jag hanterar säkert status, väntande frågor, senaste ansökningar och paus. Skriv “status”, “vad väntar på mig?”, “senaste ansökningar” eller “pausa”. När Nexus frågar efter en uppgift kan du svara direkt här.';
  }

  return 'Jag skickar inte fria Telegram-meddelanden till en extern AI i den här säkra betan. Skriv “status”, “vad väntar på mig?”, “senaste ansökningar” eller “pausa”. Svar på en aktiv Nexus-fråga behandlas lokalt.';
}
