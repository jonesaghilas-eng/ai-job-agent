import { prisma } from './db';
import { recordEvent, JobEventType } from './events';

/**
 * Outcome feedback loop — the input side of "learns from results".
 *
 * Two signals to start: `interview` and `rejection`. Everything else (ghosted,
 * offer, withdrawn) is noise until the loop is proven. An outcome is recorded as
 * an immutable `OUTCOME_RECORDED` event (the system of record) plus a status
 * update on the application.
 *
 * Inbound is channel-agnostic: a reply-email webhook, an ATS status poll, or a
 * manual mark all funnel through `recordOutcome`. `classifyOutcome` turns raw
 * reply text into a signal (lexical now, with a clean seam to LLM classification).
 */

export type OutcomeSignal = 'interview' | 'rejection';

const REJECTION_HINTS = [
  // English
  'unfortunately', 'regret to', 'not moving forward', 'will not be moving',
  'other candidates', 'not be progressing', 'decided not to', 'unsuccessful',
  'no longer considering', 'position has been filled',
  // Swedish
  'tyvärr', 'gått vidare med andra', 'inte gå vidare', 'avslag', 'valt en annan',
  'inte aktuell', 'andra kandidater',
];

const INTERVIEW_HINTS = [
  // English
  'interview', 'schedule a call', 'would like to meet', 'next step', 'book a time',
  'set up a call', 'invite you', 'meet the team', 'phone screen',
  // Swedish
  'intervju', 'boka en tid', 'träffas', 'nästa steg', 'höra av', 'vill träffa',
  'kalla dig', 'gärna prata',
];

function countHits(text: string, hints: string[]): number {
  const t = text.toLowerCase();
  return hints.reduce((n, h) => (t.includes(h) ? n + 1 : n), 0);
}

/** Classify reply text into a signal, or `unknown` when ambiguous/empty. */
export function classifyOutcome(text: string): OutcomeSignal | 'unknown' {
  if (!text || !text.trim()) return 'unknown';
  const rejection = countHits(text, REJECTION_HINTS);
  const interview = countHits(text, INTERVIEW_HINTS);
  if (rejection === 0 && interview === 0) return 'unknown';
  if (interview > rejection) return 'interview';
  if (rejection > interview) return 'rejection';
  // Tie: a rejection that mentions "intervju" (e.g. "after the interview…") is
  // more likely a rejection, so break ties toward rejection.
  return 'rejection';
}

const APPLICATION_STATUS: Record<OutcomeSignal, string> = {
  interview: 'INTERVIEW',
  rejection: 'REJECTED',
};

export interface RecordOutcomeResult {
  recorded: boolean;
  duplicate?: boolean;
}

/**
 * Record an outcome for a job. Idempotent on (jobKey, outcome): a repeated signal
 * (e.g. a webhook retry) produces exactly one `OUTCOME_RECORDED` event.
 */
export async function recordOutcome(args: {
  jobKey: string;
  outcome: OutcomeSignal;
  source?: string;
  detail?: string;
}): Promise<RecordOutcomeResult> {
  // Dedupe: one OUTCOME_RECORDED per (job, outcome).
  const prior = await prisma.jobEvent.findMany({
    where: { job_key: args.jobKey, type: JobEventType.OUTCOME_RECORDED },
    select: { payload: true },
  });
  const already = prior.some((e) => {
    const p = e.payload as { outcome?: string } | null;
    return p?.outcome === args.outcome;
  });
  if (already) return { recorded: false, duplicate: true };

  await recordEvent(
    {
      jobKey: args.jobKey,
      type: JobEventType.OUTCOME_RECORDED,
      payload: { outcome: args.outcome, detail: args.detail ?? null },
      source: args.source ?? 'inbound',
    },
    { strict: true },
  );

  // Update the most recent application's status (best-effort projection).
  const application = await prisma.application.findFirst({
    where: { job_id: args.jobKey },
    orderBy: { timestamp: 'desc' },
  });
  if (application) {
    await prisma.application.update({
      where: { id: application.id },
      data: { status: APPLICATION_STATUS[args.outcome] },
    });
  }

  return { recorded: true };
}
