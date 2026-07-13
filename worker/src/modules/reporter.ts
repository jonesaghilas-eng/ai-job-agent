/**
 * Reporting & journaling for the Nexus apply worker.
 *
 * Every telemetry event, terminal report, and diagnostic capture flows through
 * this module. It batches events to the app backend and produces structured
 * quality reports the user can audit.
 */

import type { Page } from 'playwright';
import { api } from './api-client.js';
import { providerForUrl } from './url-utils.js';
import type { QueueItem, BrowserCookie, RunReportData, InboxVerification, StageReport } from './types.js';
import { logger } from './logger.js';

const log = logger('reporter');

// ── Module-level state ─────────────────────────────────────────────────────

/** Per-job run journal: every report() line is recorded here so terminal
 *  states can emit a QUALITY REPORT without threading state through every
 *  call site. */
const runJournals = new Map<string, Array<{ t: number; step: string; detail?: string }>>();

/** Latest pre-submit Q&A snapshot per job, attached to the terminal report.
 *  Populated by snapshotFormAnswers() (in index.ts); consumed by
 *  buildRunReportData and reportTask. When index.ts is refactored to import
 *  from this module, snapshotFormAnswers should write into this same Map. */
export const answerSnapshots = new Map<string, Array<{ q: string; a: string }>>();

/** Dedup window: repeated identical events within 45 s are logged locally but
 *  not re-sent to the server. */
const recentReports = new Map<string, number>();

/** Batched event queue flushed every REPORT_FLUSH_MS or when the batch size
 *  reaches REPORT_BATCH_MAX. */
const pendingReports: Array<{ jobKey: string; step: string; detail?: string }> = [];
let reportFlushTimer: ReturnType<typeof setTimeout> | null = null;
const REPORT_FLUSH_MS = 2_000;
const REPORT_BATCH_MAX = 20;

/** Short-lived cache for apply-session cookies (avoid re-fetching on every
 *  step of a single apply flow). */
const APPLY_SESSION_CACHE_TTL_MS = 30_000;
const applySessionCache = new Map<string, { cookies: BrowserCookie[]; at: number }>();

/** Dedup task-status updates: don't re-send the same (status, phase) pair. */
const lastTaskUpdate = new Map<string, { status: string; phase: string }>();

// ── Helpers ────────────────────────────────────────────────────────────────

/** Return (or create) the run journal for a job. */
export function journalFor(
  jobKey: string,
): Array<{ t: number; step: string; detail?: string }> {
  let j = runJournals.get(jobKey);
  if (!j) {
    j = [];
    runJournals.set(jobKey, j);
  }
  return j;
}

// ── Diagnosis ──────────────────────────────────────────────────────────────

/**
 * Failure diagnosis: WHY it failed and WHAT fixes it. A bare "misslyckades"
 * teaches nothing — every non-success names its root cause and the next step,
 * so the user (or the system) can remove the obstacle instead of re-rolling.
 */
export function diagnoseOutcome(
  phase: string,
  lastEvents: Array<{ step: string; detail?: string }>,
): { varfor: string; atgard: string } | null {
  const hay = `${phase} ${lastEvents
    .slice(-12)
    .map((e) => `${e.step} ${e.detail ?? ''}`)
    .join(' | ')}`;
  const RULES: Array<{ re: RegExp; varfor: string; atgard: string }> = [
    {
      re: /EMPTY_FORM_LOOP|Formuläret tomt.*Formuläret tomt/i,
      varfor:
        'Portalen renderade aldrig några formulärfält — tungt JS-flöde, bot-skydd eller så är annonsen stängd/tillsatt.',
      atgard:
        'Systemet provar e-postansökan om adress finns; annars kontrollera om annonsen fortfarande är öppen.',
    },
    {
      re: /NO_FORM_FOUND/i,
      varfor:
        'Ingen ansökningsväg hittades på sidan (extern vidarelänk, endast e-post, eller stängd annons).',
      atgard:
        'E-postansökan används när en adress finns i annonsen; annars är jobbet sannolikt inte sökbart online.',
    },
    {
      re: /PAGE_LOAD/i,
      varfor:
        'Ansökningssidan gick inte att ladda (nere, långsam eller blockerar datacenter-IP).',
      atgard: 'Återförsöks automatiskt; kvarstår det behövs Browserbase (residential IP).',
    },
    {
      re: /CAPTCHA/i,
      varfor: 'CAPTCHA/bot-skydd stoppade flödet.',
      atgard:
        'Jobbet återförsöks med lokal diagnostik. Kvarstår det behövs inloggad browserprofil eller manuell kontroll.',
    },
    {
      re: /LOGIN|AUTH|verifieringskod|magic.?link/i,
      varfor:
        'Portalen kräver konto/inloggning med verifieringssteg som inte kunde slutföras automatiskt.',
      atgard:
        'Logga in en gång via live-vyn — sessionen sparas i browserprofilen och återanvänds för alla framtida jobb på portalen.',
    },
    {
      re: /REQUIRED_CV|CV.*inte bevisas/i,
      varfor:
        'Ett obligatoriskt CV-fält kunde inte bevisas bifogat (custom uppladdningswidget).',
      atgard: 'Widgeten behöver en portal-specifik hanterare — diagnostik sparad i patchkön.',
    },
    {
      re: /MISSING_TRUTHFUL|Behöver sann information|required field.*missing|Obligatoriska fält saknas/i,
      varfor: 'Formuläret kräver uppgifter som saknas i din profil (fabriceras aldrig).',
      atgard:
        'Fälten har lagts till i Profil → Ansökningsinfo — fyll i dem så klarar nästa försök hela vägen.',
    },
    {
      re: /LEASE_EXPIRED/i,
      varfor: 'Körningen avbröts av en omstart/deploy mitt i arbetet.',
      atgard: 'Återupptas automatiskt av nästa ledig worker.',
    },
    {
      re: /SUBMIT.*UNVERIFIED|unverified/i,
      varfor:
        'Submit klickades men portalen visade ingen läsbar bekräftelse (vissa visar bara ett mejl).',
      atgard:
        'Kolla om du fått bekräftelsemejl — då är den skickad. Jobbet omkörs inte automatiskt (dubbelspärr).',
    },
  ];
  for (const r of RULES) if (r.re.test(hay)) return { varfor: r.varfor, atgard: r.atgard };
  return null;
}

// ── Quality report ─────────────────────────────────────────────────────────

/**
 * Structured quality report — all the facts the user needs to audit an
 * application, as typed data (not a flat "·"-joined string). The UI renders
 * this as a clean, sectioned report; the text summary is kept for Telegram.
 */
export function buildRunReportData(
  jobKey: string,
  status: string,
  phase: string,
): RunReportData {
  const j = runJournals.get(jobKey) ?? [];
  const answers = (answerSnapshots.get(jobKey) ?? []).slice(0, 40);
  if (j.length === 0) {
    return {
      summary: `${status} · ${phase}`,
      status,
      statusLabel: status,
      statusIcon: '📋',
      verification:
        status === 'SUBMITTED_VERIFIED'
          ? 'verifierad'
          : 'ingen portalbekräftelse sedd',
      engines: [],
      filledFields: [],
      agentFilled: false,
      cv: 'inget CV-fält sett',
      cvUploaded: false,
      blockers: [],
      reason: null,
      nextStep: null,
      minutes: 0,
      answers,
      phase,
      jobKey,
      steps: [],
    };
  }
  const minutes = Math.max(1, Math.round((Date.now() - j[0].t) / 60000));
  const engines: string[] = [];
  if (j.some((e) => /Stagehand-superagent startar/.test(e.step)))
    engines.push('AI-agent (DeepSeek)');
  if (j.some((e) => /Analyserar sida/.test(e.step))) engines.push('Playwright');
  const filled = j
    .filter((e) => /^Fyllde \d+ av \d+/.test(e.step) && e.detail)
    .flatMap((e) => (e.detail ?? '').split(' · '))
    .filter((label, i, arr) => label && arr.indexOf(label) === i)
    .slice(0, 20);
  const agentFilled = j.some((e) =>
    /fillForm|Lokal Stagehand efterreparation/.test(`${e.step} ${e.detail ?? ''}`),
  );
  // CV truth: journal events OR the DOM snapshot (agent uploads leave no journal
  // line, which mislabeled verified applications as "inget CV-fält").
  const snapshotHasFile = answers.some((qa) => /Fil bifogad/i.test(qa.a));
  const cvUploaded =
    j.some((e) => /Laddade upp CV|CV återbifogat/.test(e.step)) || snapshotHasFile;
  const cv = cvUploaded ? 'CV uppladdat' : 'inget CV-fält sett';
  const verifyEvent = j.find(
    (e) =>
      /Skickade ansökan \(bekräftad/.test(e.step) ||
      /Verifierad via portalens ansökningslista/.test(e.step),
  );
  const verification = verifyEvent
    ? /ansökningslista/.test(verifyEvent.step)
      ? 'verifierad i portalens ansökningslista'
      : /Stagehand/.test(verifyEvent.step)
        ? 'verifierad på kvittosidan (AI-agent)'
        : 'verifierad på kvittosidan'
    : status === 'SUBMITTED_VERIFIED'
      ? 'verifierad'
      : 'ingen portalbekräftelse sedd';
  const blockers = j
    .filter((e) =>
      /Pausad|parkeras|Behöver sann information|kunde inte bevisas/.test(e.step),
    )
    .map((e) => e.step)
    .slice(0, 5);
  const diagnosis = status !== 'SUBMITTED_VERIFIED' ? diagnoseOutcome(phase, j) : null;
  const statusLabel =
    status === 'SUBMITTED_VERIFIED'
      ? 'Skickad och verifierad'
      : status === 'SUBMIT_UNVERIFIED'
        ? 'Skickad men obekräftad'
        : status === 'BLOCKED_HUMAN'
          ? 'Väntar på dig'
          : status === 'FAILED'
            ? 'Misslyckades'
            : status === 'SKIPPED'
              ? 'Hoppad över'
              : status;
  const statusIcon =
    status === 'SUBMITTED_VERIFIED'
      ? '✅'
      : status === 'SUBMIT_UNVERIFIED'
        ? '⚠️'
        : status === 'BLOCKED_HUMAN'
          ? '⏸'
          : status === 'FAILED'
            ? '❌'
            : status === 'SKIPPED'
              ? '⏭'
              : '📋';
  const parts = [
    `${statusIcon} ${statusLabel}`,
    verification,
    engines.length ? `motor: ${engines.join(' → ')}` : '',
    filled.length
      ? `fält: ${filled.join(', ')}`
      : agentFilled
        ? 'fält ifyllda av AI-agenten'
        : '',
    cv,
    blockers.length ? `hinder: ${blockers.join('; ')}` : '',
    diagnosis ? `VARFÖR: ${diagnosis.varfor}` : '',
    diagnosis ? `NÄSTA STEG: ${diagnosis.atgard}` : '',
    `${minutes} min`,
  ].filter(Boolean);
  const qa = answers.map((x) => `• ${x.q.slice(0, 80)}: ${x.a.slice(0, 120)}`);
  const base = parts.join(' · ');
  const summary = (qa.length ? `${base}\nIFYLLT:\n${qa.join('\n')}` : base).slice(0, 4000);
  // Timeline: last 30 steps for the detailed view (full detail, no truncation).
  const steps = j.slice(-30).map((e) => ({ step: e.step, detail: e.detail, t: e.t }));
  return {
    summary,
    status,
    statusLabel,
    statusIcon,
    verification,
    engines,
    filledFields: filled,
    agentFilled,
    cv,
    cvUploaded,
    blockers,
    reason: diagnosis?.varfor ?? null,
    nextStep: diagnosis?.atgard ?? null,
    minutes,
    answers,
    phase,
    jobKey,
    steps,
  };
}

// ── Apply-session cookies ──────────────────────────────────────────────────

/** Fetch the persisted browser cookies for a job's apply session. */
export async function getApplySessionCookies(
  jobKey: string,
  userId?: string,
): Promise<BrowserCookie[]> {
  const cacheKey = userId ?? jobKey;
  const now = Date.now();
  const cached = applySessionCache.get(cacheKey);
  if (cached && now - cached.at < APPLY_SESSION_CACHE_TTL_MS) return cached.cookies;
  try {
    const resp = await api<{ cookies: BrowserCookie[] }>(
      `/api/worker/apply-session?jobKey=${encodeURIComponent(jobKey)}`,
      { method: 'GET' },
    );
    const cookies = (resp.cookies ?? []).filter((c) => c && c.name && c.domain);
    applySessionCache.set(cacheKey, { cookies, at: now });
    return cookies;
  } catch {
    return [];
  }
}

// ── Event batching ─────────────────────────────────────────────────────────

/** Flush the pending event batch to the server. Best-effort — never throws. */
export async function flushReports(): Promise<void> {
  if (pendingReports.length === 0) return;
  if (reportFlushTimer) {
    clearTimeout(reportFlushTimer);
    reportFlushTimer = null;
  }
  const batch = pendingReports.splice(0, pendingReports.length);
  try {
    await api('/api/worker/event', {
      method: 'POST',
      body: JSON.stringify({ events: batch }),
    });
  } catch {
    // telemetry must never break the worker
  }
}

/** Schedule a deferred flush so rapid-fire events are batched. */
export function scheduleReportFlush(): void {
  if (reportFlushTimer) return;
  reportFlushTimer = setTimeout(() => {
    reportFlushTimer = null;
    void flushReports();
  }, REPORT_FLUSH_MS);
}

// ── Event reporting ────────────────────────────────────────────────────────

/**
 * Record a step in the job journal AND send it to the server (batched).
 * Duplicate events within 45 s are logged locally but not re-sent.
 */
export async function report(
  jobKey: string,
  step: string,
  detail?: string,
): Promise<void> {
  log.info({ message: `${step}${detail ? ` — ${detail}` : ''}`, jobKey });
  const j = journalFor(jobKey);
  j.push({ t: Date.now(), step, detail });
  if (j.length > 250) j.splice(0, j.length - 250);
  const key = `${jobKey}|${step}|${detail ?? ''}`;
  const now = Date.now();
  const last = recentReports.get(key);
  if (last && now - last < 45_000) return;
  recentReports.set(key, now);
  if (recentReports.size > 500) {
    for (const [k, t] of recentReports) {
      if (now - t > 120_000) recentReports.delete(k);
    }
  }
  pendingReports.push({ jobKey, step, detail });
  if (pendingReports.length >= REPORT_BATCH_MAX) {
    void flushReports();
  } else {
    scheduleReportFlush();
  }
}

// ── Task lifecycle ─────────────────────────────────────────────────────────

/**
 * Update the apply-task row AND, on terminal states, publish the full quality
 * report + notify the user + record the engine outcome for self-improvement.
 */
export async function reportTask(
  item: QueueItem,
  status:
    | 'QUEUED'
    | 'PREPARING'
    | 'BROWSER_RUNNING'
    | 'RETRY_SCHEDULED'
    | 'BLOCKED_HUMAN'
    | 'SUBMIT_UNVERIFIED'
    | 'SUBMITTED_VERIFIED'
    | 'FAILED'
    | 'SKIPPED',
  phase: string,
  detail?: {
    provider?: string;
    liveViewUrl?: string | null;
    browserSessionId?: string | null;
    stageReport?: unknown;
    lastError?: string | null;
    reason?: string;
  },
): Promise<void> {
  if (!item.applyTaskId) return;
  const taskKey = item.applyTaskId;
  const last = lastTaskUpdate.get(taskKey);
  if (last && last.status === status && last.phase === phase) return;
  try {
    await api('/api/worker/apply-tasks/update', {
      method: 'POST',
      body: JSON.stringify({
        taskId: item.applyTaskId,
        jobKey: item.jobKey,
        status,
        phase,
        provider: detail?.provider,
        liveViewUrl: detail?.liveViewUrl,
        browserSessionId: detail?.browserSessionId,
        stageReport: detail?.stageReport,
        lastError: detail?.lastError ?? detail?.reason ?? null,
      }),
    });
    lastTaskUpdate.set(taskKey, { status, phase });
  } catch (e) {
    log.error({ message: 'apply task update failed', jobKey: item.jobKey, error: e });
  }
  // Terminal state → publish the QUALITY REPORT: what was filled, which engine,
  // how it was verified, blockers and duration. This is the per-job receipt the
  // user evaluates the agent's work by.
  if (
    [
      'SUBMITTED_VERIFIED',
      'SUBMIT_UNVERIFIED',
      'BLOCKED_HUMAN',
      'FAILED',
      'SKIPPED',
    ].includes(status)
  ) {
    const reportData = buildRunReportData(item.jobKey, status, phase);
    const summary = reportData.summary;
    runJournals.delete(item.jobKey);
    answerSnapshots.delete(item.jobKey);
    try {
      await api('/api/worker/event', {
        method: 'POST',
        body: JSON.stringify({
          jobKey: item.jobKey,
          step: 'Slutrapport',
          detail: summary,
          data: {
            answers: reportData.answers,
            status: reportData.status,
            phase: reportData.phase,
            statusLabel: reportData.statusLabel,
            statusIcon: reportData.statusIcon,
            verification: reportData.verification,
            engines: reportData.engines,
            filledFields: reportData.filledFields,
            agentFilled: reportData.agentFilled,
            cv: reportData.cv,
            cvUploaded: reportData.cvUploaded,
            blockers: reportData.blockers,
            reason: reportData.reason,
            nextStep: reportData.nextStep,
            minutes: reportData.minutes,
            steps: reportData.steps,
          },
        }),
      });
    } catch {
      /* telemetry must never break the worker */
    }
    // Always notify the user on Telegram when a job reaches a terminal state.
    // The worker itself has no Telegram token, so it asks the app to send.
    const notifyKind: Record<
      string,
      'completed' | 'unverified' | 'blocked' | 'failed' | 'skipped'
    > = {
      SUBMITTED_VERIFIED: 'completed',
      SUBMIT_UNVERIFIED: 'unverified',
      BLOCKED_HUMAN: 'blocked',
      FAILED: 'failed',
      SKIPPED: 'skipped',
    };
    void notifyUser(item.jobKey, notifyKind[status], summary).catch(() => {});
    // Self-improvement: record which engine produced this outcome on this provider
    // so future runs pick the historically successful engine order.
    const engine = /STAGEHAND/i.test(phase)
      ? 'stagehand'
      : /SKYVERN/i.test(phase)
        ? 'skyvern'
        : 'playwright';
    const provider = detail?.provider || providerForUrl(item.applyUrl);
    try {
      await api('/api/worker/engine-outcome', {
        method: 'POST',
        body: JSON.stringify({
          jobKey: item.jobKey,
          provider,
          engine,
          ok: status === 'SUBMITTED_VERIFIED',
        }),
      });
    } catch {
      /* learning must never break the worker */
    }
  }
}

// ── Terminal status helpers ────────────────────────────────────────────────

/** Mark a job as failed with a reason. */
export async function reportFailed(jobKey: string, reason: string): Promise<void> {
  try {
    await api('/api/worker/failed', {
      method: 'POST',
      body: JSON.stringify({ jobKey, reason }),
    });
  } catch (e) {
    log.error({ message: 'reportFailed error', jobKey, error: e });
  }
}

/** Mark a job as skipped with a reason and optional detail. */
export async function reportSkipped(
  jobKey: string,
  reason: string,
  detail?: string,
): Promise<void> {
  try {
    await api('/api/worker/skipped', {
      method: 'POST',
      body: JSON.stringify({ jobKey, reason, detail }),
    });
  } catch (e) {
    log.error({ message: 'reportSkipped error', jobKey, error: e });
  }
}

/** Ask the app to notify the user (Telegram / in-app) about a terminal state. */
export async function notifyUser(
  jobKey: string,
  kind: 'completed' | 'unverified' | 'blocked' | 'failed' | 'skipped',
  detail?: string,
): Promise<void> {
  try {
    await api('/api/worker/notify', {
      method: 'POST',
      body: JSON.stringify({ jobKey, kind, detail: detail?.slice(0, 1200) }),
    });
  } catch (e) {
    log.error({ message: 'notify user failed', jobKey, error: e });
  }
}

// ── Dead-letter queue ──────────────────────────────────────────────────────

/** Persist a rich failure to the patch queue (DeadLetter) after we've tried hard. */
export async function deadLetter(
  jobKey: string,
  step: string,
  error: string,
  diagnostics?: Record<string, unknown>,
): Promise<void> {
  try {
    await api('/api/worker/deadletter', {
      method: 'POST',
      body: JSON.stringify({ jobKey, step, error, diagnostics }),
    });
  } catch (e) {
    log.error({ message: 'deadLetter post failed', jobKey, error: e });
  }
}

// ── Diagnostic capture ─────────────────────────────────────────────────────

/**
 * Rich failure diagnostics for the patch queue: the landing URL, page title,
 * a DOM text snapshot, and a compressed screenshot (base64) so a failure is
 * debuggable after the fact — not just an error string.
 *
 * Imported from Playwright so the caller doesn't need a separate import.
 */
export async function capture(
  page: Page,
  extra?: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const diag: Record<string, unknown> = { ...(extra ?? {}) };
  try {
    diag.url = page.url();
  } catch {
    /* page gone */
  }
  try {
    diag.title = await page.title();
  } catch {
    /* ignore */
  }
  try {
    const text = await page.locator('body').innerText({ timeout: 3000 });
    diag.domText = text.replace(/\s+/g, ' ').slice(0, 3000);
  } catch {
    /* ignore */
  }
  try {
    const buf = await page.screenshot({ type: 'jpeg', quality: 40 });
    if (buf.length < 400_000)
      diag.screenshot = `data:image/jpeg;base64,${buf.toString('base64')}`;
  } catch {
    /* ignore */
  }
  return diag;
}
