'use client';

import { createElement, type ReactNode } from 'react';
import {
  CheckCircle2,
  AlertCircle,
  AlertTriangle,
  PenLine,
  PauseCircle,
  XCircle,
  X,
  Circle,
  CircleDot,
  Loader2,
  Clock,
  Settings2,
} from 'lucide-react';
import type { Job } from '@/lib/api';

export const NON_APPLIABLE_STATUSES = ['APPLIED', 'APPROVED', 'REJECTED', 'DISCARDED'];

export interface StatusConfig {
  icon: ReactNode;
  label: string;
  banner: string;
  pill: string;
}

export interface WorkerReport {
  summary: string;
  answers: { q: string; a: string }[];
  at: string;
  status?: string;
  statusLabel?: string;
  statusIcon?: string;
  verification?: string;
  engines?: string[];
  filledFields?: string[];
  agentFilled?: boolean;
  cv?: string;
  cvUploaded?: boolean;
  blockers?: string[];
  reason?: string | null;
  nextStep?: string | null;
  minutes?: number;
  phase?: string;
  steps?: Array<{ step: string; detail?: string; t: number }>;
}

export function statusLabel(status: string, verification?: Job['submission_verification']): string {
  const labels: Record<string, string> = {
    FETCHED: 'Hittad',
    SCORED: 'Poängsatt',
    APPROVED: 'väntar på agent',
    APPLIED: verification === 'VERIFIED' ? 'verifierat skickad' : 'historiskt markerad',
    SUBMITTED: 'skickad',
    SUBMIT_UNVERIFIED: 'osäker submit',
    DRAFTED: 'utkast',
    REJECTED: 'avböjd',
    DISCARDED: 'borttagen',
    FAILED: 'fel',
    BLOCKED_HUMAN: 'väntar på dig',
    NEEDS_HUMAN: 'väntar på dig',
    WAITPOINT: 'väntar på åtgärd',
    ERROR: 'fel',
    DEADLETTER: 'dödat meddelande',
    QUEUED: 'i kö',
    PREPARING: 'förbereder',
    BROWSER_RUNNING: 'arbetar i browser',
    RETRY_SCHEDULED: 'retry planerad',
    SKIPPED: 'hoppad över',
    PLANNING: 'Planerar',
    RUNNING: 'Arbetar',
    PAUSED: 'Pausad',
    COMPLETED: 'Slutförd',
    CANCELLED: 'Avslutad',
    FAILED_SYSTEM: 'Systemfel',
  };
  return labels[status] ?? status.toLowerCase().replaceAll('_', ' ');
}

export function waitpointPrompt(prompt: unknown): {
  liveViewUrl?: string | null;
  provider?: string | null;
  summary?: string | null;
  applyUrl?: string | null;
  missing?: { label?: string; reason?: string; required?: boolean }[];
} {
  return prompt && typeof prompt === 'object'
    ? (prompt as {
        liveViewUrl?: string | null;
        provider?: string | null;
        summary?: string | null;
        applyUrl?: string | null;
        missing?: { label?: string; reason?: string; required?: boolean }[];
      })
    : {};
}

export function waitpointNeedsEmailVerification(prompt: ReturnType<typeof waitpointPrompt>): boolean {
  const text = `${prompt.summary ?? ''} ${prompt.provider ?? ''} ${(prompt.missing ?? []).map((m) => `${m.label ?? ''} ${m.reason ?? ''}`).join(' ')}`.toLowerCase();
  return /email_or_2fa|2fa|mfa|verification|verifier|bekräft|e-?post|sms|kod|code|magic link/.test(text);
}

export function displayWaitpointSummary(prompt: ReturnType<typeof waitpointPrompt>): string | null {
  if (waitpointNeedsEmailVerification(prompt)) {
    return 'E-postverifiering krävs. Workern försökte automatiskt; klistra in kod/magic-link eller kör automatiskt igen när inbox/Gmail är ansluten.';
  }
  return prompt.summary ?? null;
}

export function waitpointCopy(kind: string, prompt?: ReturnType<typeof waitpointPrompt>) {
  if (kind === 'SOLVE_CAPTCHA') {
    return { text: 'CAPTCHA kräver dig — öppna live browser, lös och fortsätt', action: 'Done, fortsätt' };
  }
  if (prompt && waitpointNeedsEmailVerification(prompt)) {
    return { text: 'E-postverifiering krävs — kod/magic-link eller automatiskt återförsök', action: 'Försök igen' };
  }
  if (kind === 'ANSWER_QUESTION') {
    return { text: 'Hård blocker: sann info eller verifiering krävs', action: 'Klart, fortsätt' };
  }
  if (kind === 'CONFIRM_SUBMIT') {
    return { text: 'Autopilot-submit förberedd', action: 'Fortsätt' };
  }
  return { text: 'Hård blocker', action: 'Fortsätt' };
}

export function derivedWaitpointQuestions(prompt: ReturnType<typeof waitpointPrompt>): { label: string; transient: boolean }[] {
  const missing = prompt.missing ?? [];
  const isEmailVerification = waitpointNeedsEmailVerification(prompt);
  const explicit = missing
    .map((m) => {
      const rawLabel = (m.label ?? '').trim();
      const label = isEmailVerification && /^(login\/konto|login|konto)$/i.test(rawLabel)
        ? 'Verifieringskod eller magic link från e-post/SMS'
        : rawLabel;
      return { label, transient: /kod|code|2fa|mfa|verifier|bekräft|login|konto|magic link|bankid/i.test(`${label} ${m.reason ?? ''}`) };
    })
    .filter((q, index, arr) => q.label && q.label.length <= 120 && arr.findIndex((x) => x.label === q.label) === index)
    .filter((q) => !/^captcha$/i.test(q.label));
  if (explicit.length > 0) return explicit.slice(0, 6);
  if (isEmailVerification) {
    return [{ label: 'Verifieringskod eller magic link från e-post/SMS', transient: true }];
  }
  const text = `${prompt.summary ?? ''} ${prompt.provider ?? ''}`.toLowerCase();
  if (/login|konto|account|sign in|logga in/.test(text)) {
    return [{ label: 'Vad saknas för login/konto på sidan?', transient: true }];
  }
  return [];
}

export function errorDetail(error: Job['latest_error']): string {
  if (!error) return '';
  const payload = error.payload;
  if (payload && typeof payload === 'object') {
    const p = payload as { detail?: unknown; reason?: unknown; stage?: unknown; step?: unknown };
    const parts = [p.step ?? p.stage, p.detail ?? p.reason].filter(Boolean).map(String);
    if (parts.length > 0) return parts.join(': ');
  }
  return 'Worker-fel utan detaljer.';
}

export function eventTitle(event: NonNullable<Job['recent_events']>[number]): string {
  const payload = event.payload && typeof event.payload === 'object' ? event.payload as Record<string, unknown> : {};
  if (event.type === 'WORKER_STEP' && typeof payload.step === 'string') return payload.step;
  if (event.type === 'SUBMITTED') return 'Bekräftat skickad';
  if (event.type === 'QUEUED') return 'Köad för worker';
  if (event.type === 'WAITPOINT_CREATED') return 'Parkerad för åtgärd';
  if (event.type === 'WAITPOINT_RESOLVED') return 'Åtgärd godkänd';
  if (event.type === 'ERROR') return 'Fel';
  return event.type;
}

// The worker builds the report summary as one "· "-joined line (status,
// verification, engine, filled fields, CV, blockers, reason, next step,
// duration) — readable as a log line, but it renders as an unbroken wall of
// text. Split it back into its parts so "Orsak"/"Nästa steg" stand out and the
// rest reads as a short list instead of one paragraph.
export const EMOJI_REGEX = /[\u{1F300}-\u{1F9FF}]|[\u{2600}-\u{26FF}]|[\u{2700}-\u{27BF}]|[\u{1F000}-\u{1F02F}]|[\u{1F0A0}-\u{1F0FF}]|[\u{1F100}-\u{1F1FF}]|[\u{1F200}-\u{1F2FF}]|[\u{1F300}-\u{1F5FF}]|[\u{1F600}-\u{1F64F}]|[\u{1F680}-\u{1F6FF}]|[\u{1F700}-\u{1F77F}]|[\u{1F780}-\u{1F7FF}]|[\u{1F800}-\u{1F8FF}]|[\u{1F900}-\u{1F9FF}]|[\u{1FA00}-\u{1FA6F}]|[\u{1FA70}-\u{1FAFF}]|[\u{2600}-\u{26FF}]|[\u{2700}-\u{27BF}]|[\u{FE00}-\u{FE0F}]/gu;

export function stripEmoji(text: string): string {
  return text.replace(EMOJI_REGEX, '').replace(/\s+/g, ' ').trim();
}

export function eventDetail(event: NonNullable<Job['recent_events']>[number]): string {
  const payload = event.payload && typeof event.payload === 'object' ? event.payload as Record<string, unknown> : {};
  return stripEmoji([payload.detail, payload.reason, payload.externalRef].filter((v): v is string => typeof v === 'string' && v.length > 0).join(' · '));
}

export function parseReportSummary(summary: string): { status: string; minutes: string | null; details: string[]; reason: string | null; nextStep: string | null } {
  const segments = summary.split(' · ').map((s) => s.trim()).filter(Boolean);
  const status = stripEmoji(segments.shift() ?? summary);
  let minutes: string | null = null;
  let reason: string | null = null;
  let nextStep: string | null = null;
  const details: string[] = [];
  for (const segment of segments) {
    const clean = stripEmoji(segment);
    if (/^\d+\s*min$/.test(clean)) { minutes = clean; continue; }
    if (clean.startsWith('Orsak:')) { reason = clean.slice('Orsak:'.length).trim(); continue; }
    if (clean.startsWith('Nästa steg:')) { nextStep = clean.slice('Nästa steg:'.length).trim(); continue; }
    if (clean) details.push(clean);
  }
  return { status, minutes, details, reason, nextStep };
}

export function eventPayload(event: NonNullable<Job['recent_events']>[number]): Record<string, unknown> {
  return event.payload && typeof event.payload === 'object' ? event.payload as Record<string, unknown> : {};
}

export function latestWorkerReport(job: Job | null): WorkerReport | null {
  const event = job?.recent_events?.find((e) => {
    const payload = eventPayload(e);
    return e.type === 'WORKER_STEP' && payload.step === 'Slutrapport';
  });
  if (!event) return null;
  const payload = eventPayload(event);
  const data = payload.data && typeof payload.data === 'object' ? payload.data as Record<string, unknown> : {};
  const answers = Array.isArray(data.answers)
    ? data.answers
        .filter((x): x is { q: string; a: string } => Boolean(x && typeof x === 'object' && typeof (x as { q?: unknown }).q === 'string' && typeof (x as { a?: unknown }).a === 'string'))
        .slice(0, 40)
    : [];
  const strField = (v: unknown): string | undefined => typeof v === 'string' ? v : undefined;
  const strArr = (v: unknown): string[] | undefined => Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : undefined;
  const numField = (v: unknown): number | undefined => typeof v === 'number' ? v : undefined;
  const boolField = (v: unknown): boolean | undefined => typeof v === 'boolean' ? v : undefined;
  const stepsArr = (v: unknown): Array<{ step: string; detail?: string; t: number }> | undefined => {
    if (!Array.isArray(v)) return undefined;
    return v.filter((x): x is { step: string; detail?: string; t: number } =>
      Boolean(x && typeof x === 'object' && typeof (x as { step?: unknown }).step === 'string' && typeof (x as { t?: unknown }).t === 'number'))
      .map((x) => ({
        step: (x as { step: string }).step,
        detail: typeof (x as { detail?: unknown }).detail === 'string' ? (x as { detail: string }).detail : undefined,
        t: (x as { t: number }).t,
      }));
  };
  return {
    summary: typeof payload.detail === 'string' ? payload.detail : 'Slutrapport skapad.',
    answers,
    at: event.occurred_at,
    status: strField(data.status),
    statusLabel: strField(data.statusLabel),
    statusIcon: strField(data.statusIcon),
    verification: strField(data.verification),
    engines: strArr(data.engines),
    filledFields: strArr(data.filledFields),
    agentFilled: boolField(data.agentFilled),
    cv: strField(data.cv),
    cvUploaded: boolField(data.cvUploaded),
    blockers: strArr(data.blockers),
    reason: typeof data.reason === 'string' ? data.reason : null,
    nextStep: typeof data.nextStep === 'string' ? data.nextStep : null,
    minutes: numField(data.minutes),
    phase: strField(data.phase),
    steps: stepsArr(data.steps),
  };
}

export function missingInfoEvents(job: Job | null): { label: string; fields: { key: string; label: string }[]; at: string }[] {
  return (job?.recent_events ?? [])
    .filter((e) => eventPayload(e).step === 'Behöver mer profilinfo')
    .map((e) => {
      const payload = eventPayload(e);
      const data = payload.data && typeof payload.data === 'object' ? payload.data as Record<string, unknown> : {};
      const fields = Array.isArray(data.fields)
        ? data.fields.filter((x): x is { key: string; label: string } => Boolean(x && typeof x === 'object' && typeof (x as { key?: unknown }).key === 'string' && typeof (x as { label?: unknown }).label === 'string'))
        : [];
      return {
        label: typeof payload.detail === 'string' ? payload.detail : fields.map((f) => f.label).join(' · '),
        fields,
        at: e.occurred_at,
      };
    });
}

export function taskStatusLabel(status: string, phase?: string | null): string {
  const labels: Record<string, string> = {
    QUEUED: 'Väntar i kö',
    PREPARING: 'Förbereder',
    BROWSER_RUNNING: 'Arbetar i browser',
    RETRY_SCHEDULED: 'Retry planerad',
    BLOCKED_HUMAN: 'Behöver info/verifiering',
    SUBMIT_UNVERIFIED: 'Submit osäker',
    SUBMITTED_VERIFIED: 'Verifierat skickad',
    FAILED: 'Misslyckades',
    SKIPPED: 'Hoppad',
  };
  return `${labels[status] ?? status}${phase ? ` · ${phase.replaceAll('_', ' ').toLowerCase()}` : ''}`;
}

export function getStatusConfig(status?: string, customLabel?: string): StatusConfig {
  const base = {
    icon: createElement(CircleDot, { className: 'size-5', 'aria-hidden': 'true' }),
    label: customLabel ?? (status ? statusLabel(status) : 'Okänd'),
    banner: 'bg-muted/50 border-border text-muted-foreground',
    pill: 'bg-muted text-muted-foreground border-border hover:bg-muted/80',
  };

  const configs: Record<string, StatusConfig> = {
    FETCHED: {
      icon: createElement(CircleDot, { className: 'size-5', 'aria-hidden': 'true' }),
      label: customLabel ?? 'Hittad',
      banner: 'bg-slate-50/80 border-slate-200/60 text-slate-900',
      pill: 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100',
    },
    SCORED: {
      icon: createElement(CircleDot, { className: 'size-5', 'aria-hidden': 'true' }),
      label: customLabel ?? 'Poängsatt',
      banner: 'bg-sky-50/80 border-sky-200/60 text-sky-900',
      pill: 'bg-sky-50 text-sky-700 border-sky-200 hover:bg-sky-100',
    },
    SUBMITTED_VERIFIED: {
      icon: createElement(CheckCircle2, { className: 'size-5', 'aria-hidden': 'true' }),
      label: customLabel ?? 'Verifierat skickad',
      banner: 'bg-emerald-50/80 border-emerald-200/60 text-emerald-900',
      pill: 'bg-emerald-50 text-emerald-700 border-emerald-200 hover:bg-emerald-100',
    },
    SUBMITTED: {
      icon: createElement(CheckCircle2, { className: 'size-5', 'aria-hidden': 'true' }),
      label: customLabel ?? 'Skickad',
      banner: 'bg-emerald-50/80 border-emerald-200/60 text-emerald-900',
      pill: 'bg-emerald-50 text-emerald-700 border-emerald-200 hover:bg-emerald-100',
    },
    APPLIED: {
      icon: createElement(CheckCircle2, { className: 'size-5', 'aria-hidden': 'true' }),
      label: customLabel ?? 'Ansökt',
      banner: 'bg-emerald-50/80 border-emerald-200/60 text-emerald-900',
      pill: 'bg-emerald-50 text-emerald-700 border-emerald-200 hover:bg-emerald-100',
    },
    APPROVED: {
      icon: createElement(CircleDot, { className: 'size-5', 'aria-hidden': 'true' }),
      label: customLabel ?? 'Godkänd för agent',
      banner: 'bg-blue-50/80 border-blue-200/60 text-blue-900',
      pill: 'bg-blue-50 text-blue-700 border-blue-200 hover:bg-blue-100',
    },
    SUBMIT_UNVERIFIED: {
      icon: createElement(AlertCircle, { className: 'size-5', 'aria-hidden': 'true' }),
      label: customLabel ?? 'Skickad men obekräftad',
      banner: 'bg-amber-50/80 border-amber-200/60 text-amber-900',
      pill: 'bg-amber-50 text-amber-700 border-amber-200 hover:bg-amber-100',
    },
    DRAFTED: {
      icon: createElement(PenLine, { className: 'size-5', 'aria-hidden': 'true' }),
      label: customLabel ?? 'Utkast',
      banner: 'bg-slate-50/80 border-slate-200/60 text-slate-900',
      pill: 'bg-slate-100 text-slate-700 border-slate-200 hover:bg-slate-200',
    },
    BLOCKED_HUMAN: {
      icon: createElement(PauseCircle, { className: 'size-5', 'aria-hidden': 'true' }),
      label: customLabel ?? 'Väntar på dig',
      banner: 'bg-blue-50/80 border-blue-200/60 text-blue-900',
      pill: 'bg-blue-50 text-blue-700 border-blue-200 hover:bg-blue-100',
    },
    NEEDS_HUMAN: {
      icon: createElement(PauseCircle, { className: 'size-5', 'aria-hidden': 'true' }),
      label: customLabel ?? 'Väntar på dig',
      banner: 'bg-blue-50/80 border-blue-200/60 text-blue-900',
      pill: 'bg-blue-50 text-blue-700 border-blue-200 hover:bg-blue-100',
    },
    WAITPOINT: {
      icon: createElement(PauseCircle, { className: 'size-5', 'aria-hidden': 'true' }),
      label: customLabel ?? 'Väntar på åtgärd',
      banner: 'bg-blue-50/80 border-blue-200/60 text-blue-900',
      pill: 'bg-blue-50 text-blue-700 border-blue-200 hover:bg-blue-100',
    },
    FAILED: {
      icon: createElement(XCircle, { className: 'size-5', 'aria-hidden': 'true' }),
      label: customLabel ?? 'Misslyckades',
      banner: 'bg-red-50/80 border-red-200/60 text-red-900',
      pill: 'bg-red-50 text-red-700 border-red-200 hover:bg-red-100',
    },
    ERROR: {
      icon: createElement(XCircle, { className: 'size-5', 'aria-hidden': 'true' }),
      label: customLabel ?? 'Fel',
      banner: 'bg-red-50/80 border-red-200/60 text-red-900',
      pill: 'bg-red-50 text-red-700 border-red-200 hover:bg-red-100',
    },
    DEADLETTER: {
      icon: createElement(AlertTriangle, { className: 'size-5', 'aria-hidden': 'true' }),
      label: customLabel ?? 'Dödat meddelande',
      banner: 'bg-red-50/80 border-red-200/60 text-red-900',
      pill: 'bg-red-50 text-red-700 border-red-200 hover:bg-red-100',
    },
    REJECTED: {
      icon: createElement(X, { className: 'size-5', 'aria-hidden': 'true' }),
      label: customLabel ?? 'Avböjd',
      banner: 'bg-muted/50 border-border text-muted-foreground',
      pill: 'bg-muted text-muted-foreground border-border hover:bg-muted/80',
    },
    DISCARDED: {
      icon: createElement(Circle, { className: 'size-5', 'aria-hidden': 'true' }),
      label: customLabel ?? 'Borttagen',
      banner: 'bg-muted/50 border-border text-muted-foreground',
      pill: 'bg-muted text-muted-foreground border-border hover:bg-muted/80',
    },
    SKIPPED: {
      icon: createElement(Circle, { className: 'size-5', 'aria-hidden': 'true' }),
      label: customLabel ?? 'Hoppad över',
      banner: 'bg-muted/50 border-border text-muted-foreground',
      pill: 'bg-muted text-muted-foreground border-border hover:bg-muted/80',
    },
    QUEUED: {
      icon: createElement(Circle, { className: 'size-5', 'aria-hidden': 'true' }),
      label: customLabel ?? 'I kö',
      banner: 'bg-slate-50/80 border-slate-200/60 text-slate-900',
      pill: 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100',
    },
    PREPARING: {
      icon: createElement(Settings2, { className: 'size-5', 'aria-hidden': 'true' }),
      label: customLabel ?? 'Förbereder',
      banner: 'bg-sky-50/80 border-sky-200/60 text-sky-900',
      pill: 'bg-sky-50 text-sky-700 border-sky-200 hover:bg-sky-100',
    },
    BROWSER_RUNNING: {
      icon: createElement(Loader2, { className: 'size-5 animate-spin', 'aria-hidden': 'true' }),
      label: customLabel ?? 'Arbetar i browser',
      banner: 'bg-blue-50/80 border-blue-200/60 text-blue-900',
      pill: 'bg-blue-50 text-blue-700 border-blue-200 hover:bg-blue-100',
    },
    RETRY_SCHEDULED: {
      icon: createElement(Clock, { className: 'size-5', 'aria-hidden': 'true' }),
      label: customLabel ?? 'Retry planerad',
      banner: 'bg-amber-50/80 border-amber-200/60 text-amber-900',
      pill: 'bg-amber-50 text-amber-700 border-amber-200 hover:bg-amber-100',
    },
    PLANNING: {
      icon: createElement(Settings2, { className: 'size-5', 'aria-hidden': 'true' }),
      label: customLabel ?? 'Planerar',
      banner: 'bg-sky-50/80 border-sky-200/60 text-sky-900',
      pill: 'bg-sky-50 text-sky-700 border-sky-200 hover:bg-sky-100',
    },
    RUNNING: {
      icon: createElement(Loader2, { className: 'size-5 animate-spin', 'aria-hidden': 'true' }),
      label: customLabel ?? 'Arbetar',
      banner: 'bg-primary/10 border-primary/20 text-primary-foreground',
      pill: 'bg-primary/10 text-primary border-primary/20 hover:bg-primary/20',
    },
    PAUSED: {
      icon: createElement(Clock, { className: 'size-5', 'aria-hidden': 'true' }),
      label: customLabel ?? 'Pausad',
      banner: 'bg-amber-50/80 border-amber-200/60 text-amber-900',
      pill: 'bg-amber-50 text-amber-700 border-amber-200 hover:bg-amber-100',
    },
    COMPLETED: {
      icon: createElement(CheckCircle2, { className: 'size-5', 'aria-hidden': 'true' }),
      label: customLabel ?? 'Slutförd',
      banner: 'bg-emerald-50/80 border-emerald-200/60 text-emerald-900',
      pill: 'bg-emerald-50 text-emerald-700 border-emerald-200 hover:bg-emerald-100',
    },
    CANCELLED: {
      icon: createElement(XCircle, { className: 'size-5', 'aria-hidden': 'true' }),
      label: customLabel ?? 'Avslutad',
      banner: 'bg-slate-50/80 border-slate-200/60 text-slate-900',
      pill: 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100',
    },
    FAILED_SYSTEM: {
      icon: createElement(XCircle, { className: 'size-5', 'aria-hidden': 'true' }),
      label: customLabel ?? 'Systemfel',
      banner: 'bg-red-50/80 border-red-200/60 text-red-900',
      pill: 'bg-red-50 text-red-700 border-red-200 hover:bg-red-100',
    },
  };

  return configs[status ?? ''] ?? base;
}
