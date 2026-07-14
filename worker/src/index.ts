/**
 * Nexus apply worker — Orchestration layer.
 *
 * All browser mechanics, form handling, AI agents, and reporting live in the
 * ./modules/ directory. This file is the thin orchestration layer: poll loop,
 * job processing dispatch, scheduler functions, and runtime settings.
 */
import os from 'node:os';
import Browserbase from '@browserbasehq/sdk';
import type { BrowserContext, Page, Response } from 'playwright';
import { pathToFileURL } from 'node:url';

// ── Types ──────────────────────────────────────────────────────────────────
import type {
  QueueItem,
  Session,
  FieldAnswer,
  FilledField,
  MissingField,
  StageReport,
  StagehandClient,
} from './modules/types.js';

// ── Logging ────────────────────────────────────────────────────────────────
import { logger } from './modules/logger.js';
const log = logger('worker');

// ── API & reporting ────────────────────────────────────────────────────────
import { api } from './modules/api-client.js';
import { checkBudget } from './modules/budget.js';
import { reportWorkerMetrics } from './modules/health.js';
import { initWorkerState, flushWorkerState } from './modules/worker-state.js';
import {
  report,
  reportTask,
  reportSkipped,
  reportFailed,
  deadLetter,
  capture,
  flushReports,
  getApplySessionCookies,
  answerSnapshots,
} from './modules/reporter.js';

// ── Browser session ────────────────────────────────────────────────────────
import {
  acquire,
  sleep,
  chooseBrowserRuntime,
  browserbaseAcquirePhase,
  localProfileKey,
  HEADLESS,
  useBrowserbase,
  REQUIRE_BROWSERBASE,
  USER_DATA_DIR,
  APPLY_BROWSER_MODE,
  BROWSERBASE_ESCALATION_ENABLED,
  BROWSERBASE_CAPTCHA_WAIT_MS,
  BB_API_KEY,
  BB_PROJECT_ID,
  BB_CONTEXT_ID,
  browserbaseProject,
} from './modules/browser-session.js';

// ── URL utilities ──────────────────────────────────────────────────────────
import {
  normalizeApplyUrl,
  providerForUrl,
  isJobClosedText,
  healthForApplyUrl,
  extractEmbeddedApplicationInfo,
} from './modules/url-utils.js';

// ── Form extraction ────────────────────────────────────────────────────────
import {
  acceptConsent,
  classifyPage,
  extractFields,
  findAction,
  hasAction,
  hasSubmitCandidate,
  NEXT_ACTIONS,
  INITIAL_APPLY_ACTIONS,
  countFillableFields,
  waitForAnyFormField,
} from './modules/form-extractor.js';

// ── Form filling ───────────────────────────────────────────────────────────
import {
  fill,
  clickAction,
  autonomousDomSweep,
  localBestEffortAnswers,
  summarizeFilled,
  aggressiveAutofillRequired,
  requiredStillMissing,
} from './modules/form-filler.js';

// ── Stagehand ──────────────────────────────────────────────────────────────
import {
  createStagehandClient,
  stagehandAssist,
  dismissCookieBanner,
  runLocalStagehandOwnedFullApply,
  STAGEHAND_OWNED_FIRST,
} from './modules/stagehand.js';

// ── Skyvern ────────────────────────────────────────────────────────────────
import { runSkyvernFallback, SKYVERN_ENABLED } from './modules/skyvern.js';

// ── CV handler ─────────────────────────────────────────────────────────────
import { uploadCv, stabilizeAfterCvUpload, cleanupCvTempFiles } from './modules/cv-handler.js';

// ── Submit & auth ──────────────────────────────────────────────────────────
import {
  attemptAccountAutomation,
  parkWaitpoint,
  waitForWaitpointResolution,
  softEscalate,
  stopForHardVerificationBlocker,
  tryEmailFallback,
  applyDiscoveredEmail,
  requestProfileFields,
  clickSubmit,
  requiresHumanTruth,
  markHardWalled,
  hardWallRemainingMs,
  noteSubmit,
  dailyCapReached,
  getDailyApplyCap,
  setDailyApplyCap,
  MAX_RETRIES,
  MAX_FORM_STEPS,
} from './modules/submit-auth.js';

// ── Verification ───────────────────────────────────────────────────────────
import {
  verifySubmitted,
  softSubmitSuccess,
  snapshotFormAnswers,
  verifyViaApplicationsList,
  visibleValidationErrors,
  isHardVerificationBlockerText,
} from './modules/verification.js';

// ── Re-exports (every module surface) ──────────────────────────────────────
export * from './modules/types.js';
export * from './modules/api-client.js';
export * from './modules/reporter.js';
export * from './modules/browser-session.js';
export * from './modules/url-utils.js';
export * from './modules/form-extractor.js';
export * from './modules/form-filler.js';
export * from './modules/stagehand.js';
export * from './modules/skyvern.js';
export * from './modules/cv-handler.js';
export * from './modules/submit-auth.js';
export * from './modules/verification.js';
export * from './modules/health.js';

// ── Global constants ───────────────────────────────────────────────────────
const APP_URL = (process.env.APP_URL ?? '').replace(/\/$/, '');
const POLL_INTERVAL_MS = Number(process.env.POLL_INTERVAL_MS ?? '60000');
const GMAIL_CONFIRMATION_SWEEP_MS = Number(process.env.GMAIL_CONFIRMATION_SWEEP_MS ?? String(15 * 60 * 1000));
const MAINTENANCE_SWEEP_MS = Number(process.env.MAINTENANCE_SWEEP_MS ?? String(60 * 1000));
const WORKER_CONCURRENCY = Math.max(1, Number(process.env.WORKER_CONCURRENCY ?? (useBrowserbase ? '3' : '1')));
const SHUTDOWN_TIMEOUT_MS = Number(process.env.NEXUS_SHUTDOWN_TIMEOUT_MS ?? '30000');
const METRICS_INTERVAL_MS = Number(process.env.METRICS_INTERVAL_MS ?? '30000');
const WORKER_ID = `${os.hostname()}-${process.pid}`;

// ── Shutdown state ─────────────────────────────────────────────────────────
let shuttingDown = false;
let inFlight = 0;
let lastMetricsReportAt = 0;
let sharedSession: Session | null = null;
let shutdownPromise: Promise<number> | null = null;

// ── Discreet mode: quiet hours ─────────────────────────────────────────────
let QUIET_HOURS = process.env.QUIET_HOURS ?? '23-7';
let lastSettingsFetch = 0;
const stockholmHour = (d: Date): number =>
  Number(new Intl.DateTimeFormat('sv-SE', { hour: '2-digit', hour12: false, timeZone: 'Europe/Stockholm' }).format(d));

function inQuietHours(d = new Date()): boolean {
  const m = QUIET_HOURS.match(/^(\d{1,2})\s*-\s*(\d{1,2})$/);
  if (!m) return false;
  const start = Number(m[1]) % 24, end = Number(m[2]) % 24;
  const h = stockholmHour(d);
  return start <= end ? h >= start && h < end : h >= start || h < end;
}

async function refreshRuntimeSettingsIfDue(): Promise<void> {
  const now = Date.now();
  if (now - lastSettingsFetch < 5 * 60 * 1000) return;
  lastSettingsFetch = now;
  try {
    const s = await api<{ quietHours?: string; dailyApplyCap?: number }>('/api/worker/settings');
    const prevQ = QUIET_HOURS, prevC = getDailyApplyCap();
    if (typeof s.quietHours === 'string') QUIET_HOURS = s.quietHours;
    if (typeof s.dailyApplyCap === 'number' && s.dailyApplyCap > 0) setDailyApplyCap(s.dailyApplyCap);
    if (QUIET_HOURS !== prevQ || getDailyApplyCap() !== prevC) {
      log.info(`[settings] Uppdaterat från appen: tysta timmar="${QUIET_HOURS || '24/7'}", dagligt tak=${getDailyApplyCap()}`);
    }
  } catch { /* settings poll is best-effort; keep current values */ }
}

// ── Idle logging ───────────────────────────────────────────────────────────
let lastIdleLog = 0;
function idleLog(msg: string): void {
  const n = Date.now();
  if (n - lastIdleLog > 10 * 60 * 1000) { lastIdleLog = n; log.info(msg); }
}

// ── Login mode constants ───────────────────────────────────────────────────
const LOGIN_MODE = process.argv.includes('--login') || process.env.LOGIN_MODE === 'true';
const IS_MAIN = Boolean(process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href);
const LOGIN_URLS = (process.env.LOGIN_URLS ?? 'https://www.linkedin.com/login')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

// ── Gmail confirmation sweep ───────────────────────────────────────────────
let lastGmailConfirmationSweepAt = 0;
let nextGmailConfirmationSweepAt = 0;
let gmailConfirmationSweepRunning = false;
let gmailConfirmationFailureStreak = 0;

async function sweepGmailConfirmationsIfDue(): Promise<void> {
  if (GMAIL_CONFIRMATION_SWEEP_MS <= 0) return;
  if (gmailConfirmationSweepRunning) return;
  const now = Date.now();
  if (now < nextGmailConfirmationSweepAt) return;
  if (now - lastGmailConfirmationSweepAt < GMAIL_CONFIRMATION_SWEEP_MS) return;
  lastGmailConfirmationSweepAt = now;
  gmailConfirmationSweepRunning = true;
  try {
    const res = await api<{
      sweep?: { checked: number; matched: number; verified: number; skippedNoGmail: number; needsReconnect?: unknown[]; errors?: unknown[] };
    }>('/api/worker/gmail-confirmations', {
      method: 'POST',
      body: JSON.stringify({ limit: 8 }),
      timeoutMs: 90_000,
    });
    const sweep = res.sweep;
    if (sweep && (sweep.checked > 0 || sweep.verified > 0 || (sweep.errors?.length ?? 0) > 0)) {
      log.info(
        `Gmail confirmation sweep: checked=${sweep.checked}, matched=${sweep.matched}, ` +
        `verified=${sweep.verified}, noGmail=${sweep.skippedNoGmail}, reconnect=${sweep.needsReconnect?.length ?? 0}, ` +
        `errors=${sweep.errors?.length ?? 0}`,
      );
    }
    const errorCount = sweep?.errors?.length ?? 0;
    if (sweep && sweep.verified === 0 && (sweep.needsReconnect?.length ?? 0) > 0) {
      nextGmailConfirmationSweepAt = Date.now() + 60 * 60 * 1000;
      gmailConfirmationFailureStreak = 0;
    } else if (errorCount > 0) {
      gmailConfirmationFailureStreak += 1;
      const delay = Math.min(6 * 60 * 60 * 1000, 15 * 60 * 1000 * (2 ** (gmailConfirmationFailureStreak - 1)));
      nextGmailConfirmationSweepAt = Date.now() + delay;
      log.warn(`Gmail verification pausad i ${Math.round(delay / 60000)} min efter ${errorCount} fel.`);
    } else if (sweep && sweep.checked > 0 && sweep.verified === 0) {
      gmailConfirmationFailureStreak = 0;
      nextGmailConfirmationSweepAt = Date.now() + 30 * 60 * 1000;
    } else {
      gmailConfirmationFailureStreak = 0;
      nextGmailConfirmationSweepAt = 0;
    }
  } catch (e) {
    gmailConfirmationFailureStreak += 1;
    const delay = Math.min(6 * 60 * 60 * 1000, 15 * 60 * 1000 * (2 ** (gmailConfirmationFailureStreak - 1)));
    nextGmailConfirmationSweepAt = Date.now() + delay;
    log.error({ message: 'gmail confirmation sweep failed', error: e });
  } finally {
    gmailConfirmationSweepRunning = false;
  }
}

// ── Daily Telegram digest ──────────────────────────────────────────────────
let lastDigestPokeAt = 0;
async function sendDigestIfDue(): Promise<void> {
  const now = Date.now();
  if (now - lastDigestPokeAt < 30 * 60 * 1000) return;
  lastDigestPokeAt = now;
  try {
    await api('/api/worker/digest', { method: 'POST', body: JSON.stringify({}) });
  } catch (e) {
    log.error({ message: 'digest poke failed', error: e });
  }
}

// ── Auto-trigger ───────────────────────────────────────────────────────────
const AUTO_TRIGGER_EVERY_MS = Number(process.env.AUTO_TRIGGER_EVERY_MS ?? '0');
let lastAutoTriggerAt = 0;
let autoTriggerRunning = false;
async function triggerAgentIfDue(): Promise<void> {
  if (AUTO_TRIGGER_EVERY_MS <= 0 || autoTriggerRunning) return;
  const now = Date.now();
  if (now - lastAutoTriggerAt < AUTO_TRIGGER_EVERY_MS) return;
  lastAutoTriggerAt = now;
  autoTriggerRunning = true;
  try {
    const res = await api<{ triggered?: boolean; reason?: string }>('/api/worker/trigger-agent', { method: 'POST', body: '{}' });
    if (res?.triggered) log.info(`[auto-trigger] Sourcing startad — kön var hungrig.`);
    else idleLog(`[auto-trigger] Ingen sourcing behövdes (${res?.reason ?? 'okänt'}).`);
  } catch (e) {
    log.error({ message: '[auto-trigger] misslyckades', error: e });
  } finally {
    autoTriggerRunning = false;
  }
}

// ── Maintenance sweep ──────────────────────────────────────────────────────
let lastMaintenanceSweepAt = 0;
let nextMaintenanceSweepAt = 0;
let maintenanceSweepRunning = false;

async function maintenanceSweepIfDue(): Promise<void> {
  if (MAINTENANCE_SWEEP_MS <= 0) return;
  if (maintenanceSweepRunning) return;
  const now = Date.now();
  if (now < nextMaintenanceSweepAt) return;
  if (now - lastMaintenanceSweepAt < MAINTENANCE_SWEEP_MS) return;
  lastMaintenanceSweepAt = now;
  maintenanceSweepRunning = true;
  try {
    const res = await api<{
      staleTasks?: number;
      staleSubmissionIntents?: number;
      refreshedRuns?: number;
      inboxVerification?: {
        checked: number;
        found: number;
        requeued: number;
        skippedNoGmail: number;
        needsReconnect?: unknown[];
        errors?: unknown[];
      };
    }>('/api/worker/maintenance', {
      method: 'POST',
      body: JSON.stringify({ limit: 100 }),
    });
    const inbox = res.inboxVerification;
    if (
      (res.staleTasks ?? 0) > 0 ||
      (res.staleSubmissionIntents ?? 0) > 0 ||
      (inbox && (inbox.checked > 0 || inbox.found > 0 || (inbox.needsReconnect?.length ?? 0) > 0 || (inbox.errors?.length ?? 0) > 0))
    ) {
      log.info(
        `Maintenance sweep: staleTasks=${res.staleTasks ?? 0}, ` +
        `staleSubmissionIntents=${res.staleSubmissionIntents ?? 0}, refreshedRuns=${res.refreshedRuns ?? 0}, ` +
        `inboxChecked=${inbox?.checked ?? 0}, inboxFound=${inbox?.found ?? 0}, inboxRequeued=${inbox?.requeued ?? 0}, ` +
        `inboxNoGmail=${inbox?.skippedNoGmail ?? 0}, inboxReconnect=${inbox?.needsReconnect?.length ?? 0}, ` +
        `inboxErrors=${inbox?.errors?.length ?? 0}`,
      );
    }
    const errorCount = inbox?.errors?.length ?? 0;
    if (inbox && inbox.found === 0 && (inbox.needsReconnect?.length ?? 0) > 0) {
      nextMaintenanceSweepAt = Date.now() + 60 * 60 * 1000;
    } else if (errorCount > 0) {
      const delay = Math.min(6 * 60 * 60 * 1000, 30 * 60 * 1000 * (2 ** (Math.min(errorCount, 3) - 1)));
      nextMaintenanceSweepAt = Date.now() + delay;
    } else if (inbox && inbox.checked > 0 && inbox.found === 0) {
      nextMaintenanceSweepAt = Date.now() + 30 * 60 * 1000;
    } else {
      nextMaintenanceSweepAt = 0;
    }
  } catch (e) {
    const delay = Math.min(6 * 60 * 60 * 1000, 30 * 60 * 1000);
    nextMaintenanceSweepAt = Date.now() + delay;
    log.error({ message: 'maintenance sweep failed', error: e });
  } finally {
    maintenanceSweepRunning = false;
  }
}

// ── Job processing ─────────────────────────────────────────────────────────

async function processJobImpl(shared: BrowserContext | null, item: QueueItem): Promise<void> {
  cleanupCvTempFiles();
  const wallLeft = hardWallRemainingMs(item.jobKey);
  if (wallLeft > 0) {
    await report(item.jobKey, 'Hoppar över — parkerad',
      `Fastnade på inloggning/CAPTCHA tidigare; återförsöker om ~${Math.round(wallLeft / 60000)} min. Koppla sessionen (Profil → Inloggningar) så går den igenom direkt.`);
    await reportTask(item, 'BLOCKED_HUMAN', 'HARD_WALL_COOLDOWN', { provider: providerForUrl(item.applyUrl) });
    return;
  }
  log.info({ message: `${item.title} @ ${item.company} → ${item.applyUrl}`, jobKey: item.jobKey });
  await reportTask(item, 'BROWSER_RUNNING', 'STARTING', { provider: providerForUrl(item.applyUrl) });

  const browserRuntime = chooseBrowserRuntime(item);
  const browserbaseEscalated = (item.phase ?? '').startsWith('ESCALATE_BROWSERBASE');
  let perJob: Session | null = null;
  let context: BrowserContext;
  if (browserRuntime === 'browserbase' && REQUIRE_BROWSERBASE && !useBrowserbase) {
    const reason = 'browserbase_not_configured';
    log.error({ message: 'Browserbase is required but BROWSERBASE_API_KEY is missing.', jobKey: item.jobKey });
    await report(item.jobKey, 'Apply-browser ej konfigurerad', 'Production kräver Browserbase med persistent cookies/login för externa formulär.');
    await reportFailed(item.jobKey, reason);
    await reportTask(item, item.applyTaskId ? 'FAILED' : 'RETRY_SCHEDULED', 'BROWSERBASE_NOT_CONFIGURED', {
      provider: providerForUrl(item.applyUrl),
      lastError: reason,
    });
    return;
  }
  if (browserRuntime === 'browserbase') {
    if (!useBrowserbase || !item.contextId) {
      await report(
        item.jobKey,
        !useBrowserbase ? 'Browserbase saknas — använder lokal browser' : 'Browserbase-context saknas — använder lokal browser',
        'Tiered fallback till isolerad Playwright-profil.',
      );
      perJob = await acquire(true, undefined, 'local', localProfileKey(item));
      context = perJob.context;
    } else {
      try {
        perJob = await acquire(true, item.contextId, 'browserbase', item.userId ?? item.jobKey);
        context = perJob.context;
      } catch (error) {
        const acquireError = await browserbaseAcquirePhase(error);
        await report(
          item.jobKey,
          browserbaseEscalated ? acquireError.title : `${acquireError.title} — faller tillbaka lokalt`,
          browserbaseEscalated
            ? 'Svårt fall kräver Browserbase/agent-läge. Väntar i stället för att bränna lokala försök.'
            : acquireError.message,
        );
        await deadLetter(item.jobKey, acquireError.phase.toLowerCase(), acquireError.message, {
          applyUrl: item.applyUrl,
          provider: providerForUrl(item.applyUrl),
          browserbaseContextId: item.contextId,
          browserbaseEscalated,
        });
        await reportTask(item, 'RETRY_SCHEDULED', acquireError.phase, {
          provider: providerForUrl(item.applyUrl),
          lastError: acquireError.message,
        });
        if (browserbaseEscalated && acquireError.phase !== 'BROWSERBASE_QUOTA_EXHAUSTED') return;
        perJob = await acquire(true, undefined, 'local', localProfileKey(item));
        context = perJob.context;
      }
    }
  } else if (shared) {
    context = shared;
  } else {
    perJob = await acquire(true, undefined, 'local', localProfileKey(item));
    context = perJob.context;
  }

  let page = await context.newPage();
  let serverError = false;
  page.on('response', (response: Response) => {
    if (response.request().resourceType() === 'document' && response.status() >= 500) {
      serverError = true;
    }
  });
  let stagehand: StagehandClient | null = null;
  try {
    stagehand = await createStagehandClient(browserRuntime === 'browserbase' ? perJob : null, item);
    await reportTask(item, 'BROWSER_RUNNING', 'CHECKING_BROWSER_HEALTH', {
      provider: providerForUrl(item.applyUrl),
      liveViewUrl: perJob?.liveViewUrl,
      browserSessionId: perJob?.sessionId,
    });
    const providerHealth = healthForApplyUrl(item);
    if (providerHealth) {
      await report(item.jobKey, 'Kontrollerar inloggad browser', `${providerHealth.provider}: ${providerHealth.status}`);
      if (providerHealth.status === 'logged_in') {
        await report(item.jobKey, `${providerHealth.provider} inloggad`, 'Fortsätter med samma browser-session.');
      }
      if (providerHealth.status === 'logged_out' && item.applyAccount?.email && item.applyAccount?.password) {
        await report(item.jobKey, `${providerHealth.provider} ej inloggad`, 'Workern fortsätter till ansökan och försöker login/skapa konto automatiskt.');
      }
      if (providerHealth.status === 'blocked') {
        await report(item.jobKey, `${providerHealth.provider} health-check blockerad`, 'Ignorerar health-check och försöker ansökningssidan direkt.');
      }
      if (providerHealth.status === 'logged_out' && (!item.applyAccount?.email || !item.applyAccount?.password)) {
        await report(item.jobKey, `${providerHealth.provider} ej inloggad`, 'Apply-konto saknar uppgifter; workern försöker ändå fylla det den kan.');
      }
    }

    const targetApplyUrl = normalizeApplyUrl(item.applyUrl);
    const sessionProvider = providerForUrl(item.applyUrl);
    const cookies = await getApplySessionCookies(item.jobKey, item.userId);
    if (cookies.length > 0) {
      try {
        await page.context().addCookies(cookies as Parameters<BrowserContext['addCookies']>[0]);
        await report(item.jobKey, 'Använder din inloggade session', `${cookies.length} cookies (${sessionProvider}) — ansöker som dig`);
      } catch {
        // cookie shape rejected — carry on.
      }
    }
    await report(item.jobKey, `Öppnade webbläsaren (${browserRuntime === 'browserbase' && perJob?.sessionId ? 'Browserbase' : 'lokal Chromium'})`, targetApplyUrl);
    let loaded = false;
    for (let attempt = 0; attempt <= MAX_RETRIES && !loaded; attempt++) {
      try {
        const response = await page.goto(targetApplyUrl, { waitUntil: 'domcontentloaded', timeout: 25_000 });
        if (response && response.status() >= 500) {
          throw new Error(`server returned ${response.status()}`);
        }
        loaded = true;
      } catch (e) {
        if (attempt === MAX_RETRIES) {
          const msg = e instanceof Error ? e.message : 'error';
          log.error({ message: `page load failed after ${MAX_RETRIES + 1} tries — skipping.`, jobKey: item.jobKey, error: msg });
          await deadLetter(item.jobKey, 'page_load', `page load failed after ${MAX_RETRIES + 1} tries: ${msg}`, { applyUrl: item.applyUrl });
          await reportFailed(item.jobKey, `page load: ${msg}`);
          await reportTask(item, 'RETRY_SCHEDULED', 'PAGE_LOAD_FAILED', {
            provider: providerForUrl(item.applyUrl),
            lastError: msg,
          });
          return;
        }
        await report(item.jobKey, `Sidan svarade inte — försöker igen (${attempt + 1}/${MAX_RETRIES})`);
        await sleep(2000 * (attempt + 1));
      }
    }
    await report(item.jobKey, 'Öppnade ansökningssidan');

    const firstProviderStats = item.engineStats?.[providerForUrl(item.applyUrl)]?.stagehand;
    const stagehandDiscouraged = Boolean(firstProviderStats && firstProviderStats.ok === 0 && firstProviderStats.fail >= 3);
    if (stagehandDiscouraged) {
      await report(item.jobKey, 'Erfarenhet styr motorvalet', `Stagehand har ${firstProviderStats!.fail} misslyckanden utan träff på ${providerForUrl(item.applyUrl)} — börjar deterministiskt istället.`);
    }
    if (STAGEHAND_OWNED_FIRST && !stagehandDiscouraged) {
      const firstProvider = providerForUrl(item.applyUrl);
      const ownedFirst = await runLocalStagehandOwnedFullApply({
        item,
        provider: firstProvider,
        stageReport: [],
        reason: 'STAGEHAND_OWNED_FIRST',
      });
      if (ownedFirst.submitted) return;
      if (ownedFirst.clickedSubmit) {
        await report(item.jobKey, 'Lokal Stagehand klickade submit men verifierade inte', ownedFirst.reason ?? 'Fortsätter inte blint för att undvika dubbelansökan.');
        await api('/api/worker/unverified-submission', {
          method: 'POST',
          body: JSON.stringify({
            jobKey: item.jobKey,
            externalRef: targetApplyUrl,
            reason: ownedFirst.reason ?? 'local Stagehand clicked submit but no portal confirmation was detected',
          }),
        }).catch(() => {});
        await reportTask(item, 'SUBMIT_UNVERIFIED', 'LOCAL_STAGEHAND_FIRST_UNVERIFIED', {
          provider: firstProvider,
          lastError: ownedFirst.reason ?? 'local Stagehand clicked submit but no portal confirmation was detected',
        });
        return;
      }
      if (ownedFirst.attempted && isHardVerificationBlockerText(ownedFirst.reason)) {
        await stopForHardVerificationBlocker({
          item,
          page,
          provider: firstProvider,
          stageReport: [],
          reason: ownedFirst.reason ?? 'email_or_human_verification_required',
          phase: 'EMAIL_OR_HUMAN_VERIFICATION_REQUIRED',
        });
        return;
      }
      const skyvernSecond = await runSkyvernFallback({
        item,
        provider: firstProvider,
        stageReport: [],
        reason: ownedFirst.reason
          ? `Stagehand-first did not verify: ${ownedFirst.reason}`
          : 'Stagehand-first did not produce a verified submit',
      });
      if (skyvernSecond.submitted || skyvernSecond.clickedSubmit) return;
      if (ownedFirst.attempted) {
        await report(item.jobKey, 'Agentkedjan gav ingen verifierad submit', 'Fortsätter med Playwright-verifiering och provider-specifika fallbacks.');
      }
    }

    // ── Multi-step form loop ──────────────────────────────────────────────
    const allFilled: FilledField[] = [];
    const allMissing: MissingField[] = [];
    const stageReport: StageReport[] = [];
    let provider = 'Generic';
    let zeroFieldApplyClicks = 0;
    let consecutiveEmptyFormSteps = 0;
    const repeatedStepSignatures = new Map<string, number>();

    for (let step = 1; step <= MAX_FORM_STEPS; step++) {
      await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
      await page.waitForTimeout(step === 1 ? 2500 : 1200);
      await acceptConsent(page);
      await page.waitForTimeout(500);

      if (serverError) {
        serverError = false;
        await report(item.jobKey, 'Serverfel upptäckt — laddar om ansökningsidan');
        try { await page.goto(targetApplyUrl, { waitUntil: 'domcontentloaded', timeout: 25_000 }); } catch { /* retry on next loop */ }
        step--;
        continue;
      }

      const classification = await classifyPage(page);
      provider = classification.provider;
      await report(item.jobKey, `Analyserar sida ${step}`, `${classification.provider} · ${classification.pageKind}`);

      if (classification.pageKind === 'confirmation') {
        await api('/api/worker/submitted', {
          method: 'POST',
          body: JSON.stringify({ jobKey: item.jobKey, externalRef: page.url() }),
        });
        await reportTask(item, 'SUBMITTED_VERIFIED', 'ALREADY_CONFIRMED', {
          provider,
          stageReport,
        });
        await report(item.jobKey, 'Ansökan verkar redan vara mottagen', page.url());
        return;
      }

      if (classification.blockers.includes('captcha') || classification.blockers.includes('login')) {
        const captcha = classification.blockers.includes('captcha');
        let captchaCleared = false;
        if (captcha && perJob?.sessionId && BROWSERBASE_CAPTCHA_WAIT_MS > 0) {
          await report(item.jobKey, 'Browserbase försöker lösa CAPTCHA', `${Math.round(BROWSERBASE_CAPTCHA_WAIT_MS / 1000)}s max`);
          const deadline = Date.now() + BROWSERBASE_CAPTCHA_WAIT_MS;
          while (Date.now() < deadline) {
            await page.waitForTimeout(3000);
            const refreshed = await classifyPage(page);
            if (!refreshed.blockers.includes('captcha')) {
              await report(item.jobKey, 'CAPTCHA passerad av Browserbase-sessionen', 'Fortsätter i samma browser.');
              await reportTask(item, 'BROWSER_RUNNING', 'CAPTCHA_AUTOSOLVED', {
                provider: refreshed.provider,
                liveViewUrl: perJob?.liveViewUrl,
                browserSessionId: perJob?.sessionId,
                stageReport,
              });
              captchaCleared = true;
              break;
            }
          }
        }
        if (captchaCleared) continue;
        if (captcha) {
          if (SKYVERN_ENABLED) {
            await report(item.jobKey, 'CAPTCHA upptäckt — molnagent försöker', `${provider} · andra automationslagret`);
            const skyvern = await runSkyvernFallback({
              item,
              provider,
              stageReport,
              reason: 'CAPTCHA detected by page classifier',
            });
            if (skyvern.submitted || skyvern.clickedSubmit) return;
          }
          await report(item.jobKey, 'CAPTCHA/robot-kontroll upptäckt', 'Molnfallback är avstängd; jobbet återköas med lokal diagnostik.');
          await reportTask(item, 'RETRY_SCHEDULED', 'CAPTCHA_LOCAL_RETRY', {
            provider,
            stageReport,
            lastError: 'captcha_or_robot_check_detected',
          });
          return;
        }
        let authReason = '';
        if (!captcha) {
          await report(item.jobKey, 'Försöker login/konto automatiskt', `${provider} · ${item.applyAccount?.autoCreate ? 'konto-skapande tillåtet' : 'login först'}`);
          const auth = await attemptAccountAutomation(page, item);
          if (auth.status === 'continued') {
            await report(item.jobKey, 'Login/konto klart — fortsätter', auth.reason);
            continue;
          }
          if (auth.reason === 'auth_fields_not_found') {
            await report(item.jobKey, 'Ignorerar falskt login-spår', 'Hittade inga synliga auth-fält; fortsätter analysera sidan som vanlig ansökan.');
            classification.blockers = classification.blockers.filter((blocker) => blocker !== 'login');
          } else {
            authReason = auth.reason;
            await report(item.jobKey, 'Login/konto kräver mänskligt steg', auth.reason);
          }
        }
        if (!captcha && !classification.blockers.includes('login')) {
          // Hidden auth widgets — not a real blocker; continue below.
        } else {
        const authNeedsCaptchaSolver = /captcha|robot|verify you are human|human_verification_required/i.test(authReason);
        if (!captcha && authNeedsCaptchaSolver) {
          if (SKYVERN_ENABLED) {
            await report(item.jobKey, 'Login/konto träffade robot-kontroll — molnagent försöker', `${provider} · ${authReason || 'captcha_or_robot_check'}`);
            const skyvern = await runSkyvernFallback({
              item,
              provider,
              stageReport,
              reason: `Auth flow CAPTCHA/robot check: ${authReason || 'captcha_or_robot_check'}`,
            });
            if (skyvern.submitted || skyvern.clickedSubmit) return;
            await report(item.jobKey, 'Molnagent kunde inte lösa robot-kontrollen', `${skyvern.reason || 'okänt fel'} — jobbet återförsöks.`);
          } else {
            await report(item.jobKey, 'Robot-kontroll upptäckt i login', 'Molnfallback är avstängt; jobbet återförsöks.');
          }
          await reportTask(item, 'RETRY_SCHEDULED', 'CAPTCHA_LOGIN_RETRY', {
            provider,
            stageReport,
            lastError: `${authReason || 'captcha_or_robot_check'} — skyvern_required`,
          });
          return;
        }
        const hardAuth = /human_verification_required|verification|verifiering|2fa|mfa|bankid|magic link|code|kod|robot/i.test(authReason);
        if (!captcha && !hardAuth) {
          const reason = `login/account automation did not progress (${authReason || 'auth_needs_retry'})`;
          await report(item.jobKey, 'Login/konto kunde inte slutföras autonomt', reason);
          await softEscalate({
            item,
            phase: 'LOGIN_ACCOUNT_AUTOMATION_RETRY',
            reason,
            page,
            provider,
            stageReport,
            diagnostics: { authReason },
          });
          return;
        }
        const reason = captcha
          ? 'CAPTCHA eller bot-kontroll kräver mänskligt steg'
          : `Inloggning, konto eller e-postverifiering krävs i ansökningsflödet (${authReason || 'auth_needs_human'})`;
        const authIsEmailVerification = /email_or_2fa|verification|verifiering|2fa|mfa|magic link|code|kod|e-?post|sms/i.test(authReason);
        const hasLiveView = Boolean(perJob?.liveViewUrl);

        if (captcha) {
          await report(item.jobKey, 'CAPTCHA/robot-kontroll pausade inte av Skyvern', 'Jobbet återförsöks så att Skyvern kan försöka igen.');
          await reportTask(item, 'RETRY_SCHEDULED', 'CAPTCHA_SKYVERN_RETRY', {
            provider,
            stageReport,
            lastError: reason,
          });
          return;
        }

        await report(
          item.jobKey,
          authIsEmailVerification ? 'Väntar på verifieringskod/magic-link' : 'Pausad för inloggning',
          hasLiveView ? 'Öppna live browser och tryck Done när det är löst.' : reason,
        );
        const waitpointId = await parkWaitpoint({
          item,
          kind: 'ANSWER_QUESTION',
          summary: authIsEmailVerification
            ? `${reason}. Klistra in verifieringskoden/magic-länken från din e-post här, så kör workern om med den. (Slipper du helt om du loggar in på "${provider}" i Profil → Inloggningar en gång.)`
            : `${reason}. BÄSTA LÖSNINGEN: logga in på "${provider}" en gång i Profil → Inloggningar — din session sparas och agenten ansöker som dig utan att fastna på login igen. Alternativt: öppna live browser, lös steget och tryck Done.`,
          filled: allFilled,
          missing: [{
            label: authIsEmailVerification ? 'Verifieringskod eller magic link från e-post/SMS' : 'Login/konto',
            reason: authReason || 'auth_automation_needs_human',
            required: true,
          }],
          provider,
          stageReport,
          liveViewUrl: perJob?.liveViewUrl,
          browserSessionId: perJob?.sessionId,
        });
        markHardWalled(item.jobKey);
        await reportTask(item, 'BLOCKED_HUMAN', captcha ? 'CAPTCHA_HANDOFF' : 'LOGIN_HANDOFF', {
          provider,
          liveViewUrl: perJob?.liveViewUrl,
          browserSessionId: perJob?.sessionId,
          stageReport,
          lastError: reason,
        });

        if (!waitpointId || !hasLiveView) return;

        const status = await waitForWaitpointResolution(item.jobKey, waitpointId);
        if (status === 'RESOLVED') {
          await report(item.jobKey, captcha ? 'CAPTCHA löst — fortsätter' : 'Inloggning klar — fortsätter');
          await reportTask(item, 'BROWSER_RUNNING', captcha ? 'RESUMED_AFTER_CAPTCHA' : 'RESUMED_AFTER_LOGIN', {
            provider,
            liveViewUrl: perJob?.liveViewUrl,
            browserSessionId: perJob?.sessionId,
            stageReport,
          });
          continue;
        }
        if (status === 'EXPIRED') {
          await report(item.jobKey, 'Mänskligt steg löpte ut', 'Jobbet ligger kvar som waitpoint.');
          return;
        }
        await report(item.jobKey, 'Mänskligt steg väntar fortfarande', 'Sessionen stängs; jobbet kan fortsätta från kön när waitpointen är löst.');
        return;
        }
      }

      if (await dismissCookieBanner(page)) {
        await report(item.jobKey, 'Cookie-banner hanterad', 'Stängde samtyckesdialogen innan formulärläsning.');
        await page.waitForLoadState('domcontentloaded', { timeout: 10_000 }).catch(() => {});
        await page.waitForTimeout(1500);
      }
      let { fields, handles, fileHandles } = await extractFields(page);
      if (fields.length === 0 && fileHandles.length === 0) {
        await report(item.jobKey, 'Formuläret tomt — väntar på sen rendering…');
        const appeared = await waitForAnyFormField(page, 12_000);
        if (appeared) ({ fields, handles, fileHandles } = await extractFields(page));
      }
      await report(item.jobKey, `Läste steg ${step}`, `${fields.length} fält, ${fileHandles.length} filuppladdning(ar)`);
      if (fields.length === 0 && fileHandles.length === 0) {
        consecutiveEmptyFormSteps++;
      } else {
        consecutiveEmptyFormSteps = 0;
      }

      if (fields.length === 0 && fileHandles.length === 0) {
        if (consecutiveEmptyFormSteps >= 3) {
          const reason = `${classification.provider} showed ${consecutiveEmptyFormSteps} consecutive empty form steps`;
          await report(item.jobKey, classification.provider === 'Teamtailor' ? 'Teamtailor-formulär laddade inte fält' : 'Tomt formulär upprepat — eskalerar', reason);
          if (classification.provider === 'Teamtailor' && await tryEmailFallback(item, page, provider, stageReport)) return;
          await softEscalate({
            item,
            phase: classification.provider === 'Teamtailor' ? 'TEAMTAILOR_EMPTY_FORM_LOOP' : 'GENERIC_EMPTY_FORM_LOOP',
            reason,
            page,
            provider,
            stageReport,
            diagnostics: { classification, consecutiveEmptyFormSteps, currentUrl: page.url() },
          });
          return;
        }
        const embedded = await extractEmbeddedApplicationInfo(page);
        if (embedded.closed) {
          const detail = embedded.applicationUrl
            ? `Portalen säger att jobbet är stängt. Hittad ansökningslänk: ${embedded.applicationUrl}`
            : 'Portalen säger att jobbet inte tar emot ansökningar.';
          await report(item.jobKey, 'Jobbet är stängt — autopilot går vidare', detail);
          await reportSkipped(item.jobKey, 'JOB_CLOSED', detail);
          await reportTask(item, 'SKIPPED', 'JOB_CLOSED', {
            provider,
            stageReport,
            lastError: 'job_closed_not_accepting_applications',
          });
          return;
        }
        if (embedded.applicationUrl && embedded.applicationUrl !== page.url()) {
          if (/^mailto:/i.test(embedded.applicationUrl)) {
            await report(item.jobKey, 'Hittade e-postansökan i sidan', embedded.applicationUrl);
            await applyDiscoveredEmail(item, embedded.applicationUrl, provider, stageReport);
            return;
          }
          await report(item.jobKey, 'Hittade inbäddad ansökningslänk', embedded.applicationUrl);
          await page.goto(normalizeApplyUrl(embedded.applicationUrl), { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(async (e) => {
            await report(item.jobKey, 'Inbäddad ansökningslänk svarade inte', e instanceof Error ? e.message : String(e));
          });
          continue;
        }

        if (await hasAction(page, NEXT_ACTIONS)) {
          await report(item.jobKey, `Steg ${step} klart — fortsätter`);
          await clickAction(page, NEXT_ACTIONS);
          await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
          await page.waitForTimeout(1200);
          continue;
        }

        // Review/summary page: no form fields to fill but the page may have a
        // final submit button. Try this before looking for an "Apply" action so
        // we don't accidentally click a header navigation link.
        const hasSubmit = await hasSubmitCandidate(page);
        const formComplete = allMissing.length === 0 && !classification.blockers.length;
        const mayAutoSubmit = Boolean(item.autoSubmit) || Boolean(item.readyToSubmit);
        const submitNow = formComplete && mayAutoSubmit;
        if (submitNow && hasSubmit) {
          await report(item.jobKey, 'Review-sida klar — försöker submit', 'Inga fält att fylla i, hittade submit-knapp');
          const claim = await api<{ ok: boolean; reason?: string }>('/api/worker/claim-submit', {
            method: 'POST',
            body: JSON.stringify({ jobKey: item.jobKey, auto: Boolean(item.autoSubmit) }),
          });
          if (claim.ok) {
            const beforeUrl = page.url();
            const submit = await clickSubmit(page);
            if (submit.clicked) {
              await report(item.jobKey, 'Submit klickad', submit.strategy);
              await page.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {});
              const verified = await verifySubmitted(page, beforeUrl);
              let softVerified = false;
              if (!verified) softVerified = await softSubmitSuccess(page);
              let listVerified = false;
              if (!verified && !softVerified && (await visibleValidationErrors(page)).length === 0) {
                listVerified = await verifyViaApplicationsList(page, item.title);
                if (listVerified) await report(item.jobKey, 'Verifierad via portalens ansökningslista', 'Jobbet syns under Mina ansökningar.');
              }
              if (verified || softVerified || listVerified) {
                await api('/api/worker/submitted', {
                  method: 'POST',
                  body: JSON.stringify({ jobKey: item.jobKey, externalRef: page.url() }),
                });
                await reportTask(item, 'SUBMITTED_VERIFIED', listVerified ? 'SUBMITTED_VERIFIED_APPLICATIONS_LIST' : softVerified ? 'SUBMITTED_FORM_CONSUMED' : 'SUBMITTED_VERIFIED', {
                  provider,
                  stageReport,
                });
                await report(item.jobKey, listVerified ? 'Skickade ansökan (bekräftad i ansökningslistan)' : softVerified ? 'Skickade ansökan (formuläret försvann — klart)' : 'Skickade ansökan (bekräftad)', page.url());
                return;
              }
              const validationErrors = await visibleValidationErrors(page);
              await report(item.jobKey, 'Submit verifierades inte', validationErrors.join(' · ').slice(0, 260));
              // fall through to stagehand fallback / NO_FORM_FOUND
            } else {
              await report(item.jobKey, 'Submit-knapp saknas efter auktorisering', 'claim ok men clickSubmit misslyckades');
            }
          } else {
            await report(item.jobKey, 'Submit ej auktoriserad', claim.reason || 'unknown');
          }
        } else if (hasSubmit && formComplete && !mayAutoSubmit) {
          // Review page (no fields) but user has not confirmed submit yet. Park
          // safely so the human can approve before the final click.
          await reportTask(item, 'BLOCKED_HUMAN', 'CONFIRM_SUBMIT', {
            provider,
            stageReport,
            lastError: 'Awaiting user confirmation before final submit',
          });
          await report(item.jobKey, 'Pausad för submit-bekräftelse', 'Review-sida klar — väntar på användarbekräftelse');
          return;
        }

        const beforeUrl = page.url();
        const popupPromise = page.waitForEvent('popup', { timeout: 8000 }).catch(() => null);
        const clicked = await clickAction(page, INITIAL_APPLY_ACTIONS);
        const popup = await popupPromise;
        if (clicked) {
          if (popup) {
            await report(item.jobKey, 'Ansökningsknappen öppnade ny flik', popup.url());
            await popup.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
            await page.close().catch(() => {});
            page = popup;
            continue;
          }
          await report(item.jobKey, 'Hittade ansökningsknapp — går vidare');
          await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
          await waitForAnyFormField(page, 8000).catch(() => false);
          const postClickFields = await countFillableFields(page);
          if (postClickFields === 0) {
            zeroFieldApplyClicks++;
          } else {
            zeroFieldApplyClicks = 0;
          }
          if (zeroFieldApplyClicks >= 2) {
            const reason = `apply action repeated ${zeroFieldApplyClicks} times but no form fields appeared`;
            await report(item.jobKey, 'Ansökningsknapp fastnade utan formulär', reason);
            await softEscalate({
              item,
              phase: 'APPLY_BUTTON_LOOP_NO_FIELDS',
              reason,
              page,
              provider,
              stageReport,
              diagnostics: { classification, postClickFields, zeroFieldApplyClicks },
            });
            return;
          }
          if (page.url() === beforeUrl && postClickFields === 0) {
            const reason = 'apply button clicked but no navigation, popup, or form appeared';
            await report(item.jobKey, 'Ansökningsknapp gav ingen ny sida', reason);
            await softEscalate({
              item,
              phase: 'APPLY_BUTTON_NO_PROGRESS',
              reason,
              page,
              provider,
              stageReport,
              diagnostics: { classification },
            });
            return;
          }
          continue;
        }

        const assisted = await stagehandAssist({
          stagehand,
          page,
          item,
          purpose: 'find_form',
          provider,
          detail: classification.pageKind,
        });
        if (assisted.progressed) continue;

        if (/send-cv|apply|application|candidate/i.test(page.url()) && step < MAX_FORM_STEPS) {
          if (/careers\.oniverse\.it\/en-US\/carriere\/send-cv/i.test(page.url())) {
            const fixedUrl = page.url().replace('/en-US/', '/en-GB/');
            await report(item.jobKey, 'Byter Oniverse-språk för formuläret', fixedUrl);
            await page.goto(fixedUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => {});
          }
          await report(item.jobKey, 'Väntar på formulärfält', page.url());
          await waitForAnyFormField(page, 10_000).catch(() => false);
          await page.waitForTimeout(1000);
          continue;
        }

        const reason = classification.pageKind === 'external_listing'
          ? 'hittade jobbannons men ingen fungerande ansökningsknapp'
          : 'no fillable form found';
        await report(item.jobKey, 'Stötte på ett hinder', reason);
        if (await tryEmailFallback(item, page, provider, stageReport)) return;
        await softEscalate({
          item,
          phase: 'NO_FORM_FOUND',
          reason,
          page,
          provider,
          stageReport,
          diagnostics: { classification },
        });
        return;
      }

      let answers: FieldAnswer[];
      try {
        if (item.phase?.startsWith('WAITPOINT_CONFIRM_SUBMIT_RESOLVED') && item.readyToSubmit) {
          // The user already confirmed submission and the form was filled in the
          // previous run. Reuse the values captured from the page so we don't
          // replay the expensive LLM mapping for steps that are already done.
          answers = fields.map((f) => ({ name: f.name, value: f.value ?? '', confident: true, reason: 'resumed_from_previous_run' }));
        } else {
          const mapped = await api<{ answers: FieldAnswer[] }>(
            '/api/worker/map-fields',
            { method: 'POST', body: JSON.stringify({ jobKey: item.jobKey, fields, page: { url: page.url(), provider, step } }) },
          );
          answers = mapped.answers;
        }
      } catch (error) {
        const reason = error instanceof Error ? error.message : 'field_mapping_failed';
        await report(item.jobKey, 'Formulärmappning misslyckades', reason);
        const delegated = await stagehandAssist({
          stagehand,
          page,
          item,
          purpose: 'full_apply',
          provider,
          detail: `field mapping failed: ${reason}`,
        });
        if (delegated.attempted) {
          await page.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {});
          await page.waitForTimeout(2000);
          if (await verifySubmitted(page, page.url())) {
            await api('/api/worker/submitted', {
              method: 'POST',
              body: JSON.stringify({ jobKey: item.jobKey, externalRef: page.url() }),
            });
            await reportTask(item, 'SUBMITTED_VERIFIED', 'SUBMITTED_VERIFIED_AFTER_MAPPING_FAILURE_AGENT', {
              provider,
              stageReport,
            });
            await report(item.jobKey, 'Skickade ansökan (bekräftad via Browserbase-agent)', page.url());
            return;
          }
          const refreshed = await extractFields(page);
          fields = refreshed.fields;
          handles = refreshed.handles;
          fileHandles = refreshed.fileHandles;
          if (fields.length > 0 || fileHandles.length > 0) {
            await report(item.jobKey, 'Fortsätter efter agentåterhämtning', `${fields.length} fält, ${fileHandles.length} filuppladdning(ar)`);
            continue;
          }
        }
        const missing = fields
          .filter((field) => field.required)
          .map((field) => ({
            label: field.label || field.name,
            name: field.name,
            reason: 'ai_mapping_failed',
            required: true,
          }));
        await softEscalate({
          item,
          phase: 'FIELD_MAPPING_FAILED',
          reason,
          page,
          provider,
          stageReport,
          diagnostics: { missing },
        });
        return;
      }
      let fillResult = await fill(handles, fields, answers);
      let sweepCount = await autonomousDomSweep(page, item);
      if (sweepCount) await report(item.jobKey, 'Autonom efterfyllning', `${sweepCount} standardfält/samtycken/dropdowns`);
      allFilled.push(...fillResult.filled.map((f) => ({ ...f, label: `Steg ${step}: ${f.label}` })));
      let domMissing = await requiredStillMissing(page);
      await report(
        item.jobKey,
        `Fyllde ${fillResult.filled.length} av ${fields.length} fält`,
        domMissing.length ? `${domMissing.length} saknas efter kontroll` : summarizeFilled(fillResult.filled),
      );

      if (fields.length > 0 && fillResult.filled.length === 0) {
        const localAnswers = localBestEffortAnswers(item, fields);
        const localFill = await fill(handles, fields, localAnswers);
        if (localFill.filled.length) {
          fillResult.filled.push(...localFill.filled);
          allFilled.push(...localFill.filled.map((f) => ({ ...f, label: `Steg ${step} lokal fallback: ${f.label}` })));
          await report(item.jobKey, 'Lokal superagent fyllde fallbackfält', summarizeFilled(localFill.filled) ?? `${localFill.filled.length} av ${fields.length} fält`);
        }
        const secondSweep = await autonomousDomSweep(page, item);
        if (secondSweep) {
          sweepCount += secondSweep;
          await report(item.jobKey, 'Autonom efterfyllning efter lokal fallback', `${secondSweep} standardfält/samtycken/dropdowns`);
        }
        domMissing = await requiredStillMissing(page);
      }

      if (stagehand && (fillResult.filled.length === 0 || domMissing.length > 0) && !requiresHumanTruth(domMissing)) {
        const assisted = await stagehandAssist({
          stagehand,
          page,
          item,
          purpose: fillResult.filled.length === 0 ? 'full_apply' : 'fill_missing',
          provider,
          detail: fillResult.filled.length === 0
            ? 'deterministic fill produced 0 filled fields'
            : `${domMissing.length} required field(s) still empty after deterministic fill`,
        });
        if (assisted.attempted) {
          await page.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {});
          await page.waitForTimeout(1500);
          if (await verifySubmitted(page, page.url())) {
            await api('/api/worker/submitted', {
              method: 'POST',
              body: JSON.stringify({ jobKey: item.jobKey, externalRef: page.url() }),
            });
            await reportTask(item, 'SUBMITTED_VERIFIED', 'SUBMITTED_VERIFIED_DURING_AGENT_FILL', {
              provider,
              stageReport,
            });
            await report(item.jobKey, 'Skickade ansökan (bekräftad via Browserbase-agent)', page.url());
            return;
          }
          const refreshed = await extractFields(page);
          fields = refreshed.fields;
          handles = refreshed.handles;
          fileHandles = refreshed.fileHandles;
          const retryMapped = await api<{ answers: FieldAnswer[] }>(
            '/api/worker/map-fields',
            { method: 'POST', body: JSON.stringify({ jobKey: item.jobKey, fields, page: { url: page.url(), provider, step, retry: true } }) },
          ).catch(() => null);
          if (retryMapped?.answers?.length) {
            fillResult = await fill(handles, fields, retryMapped.answers);
            if (fillResult.filled.length) {
              allFilled.push(...fillResult.filled.map((f) => ({ ...f, label: `Steg ${step} retry: ${f.label}` })));
              await report(item.jobKey, 'Fyllde efter agentåterhämtning', `${fillResult.filled.length} av ${fields.length} fält`);
            }
          }
          sweepCount = await autonomousDomSweep(page, item);
          if (sweepCount) await report(item.jobKey, 'Autonom efterfyllning efter agent', `${sweepCount} standardfält/samtycken/dropdowns`);
          domMissing = await requiredStillMissing(page);
        }
      }

      const cvUploaded = await uploadCv(item.jobKey, item.userId, fileHandles, page).catch(() => 0);
      if (cvUploaded) {
        allFilled.push({ label: `Steg ${step}: CV`, value: 'uppladdat' });
        await report(item.jobKey, 'Laddade upp CV', `${cvUploaded}/${fileHandles.length} fält`);
        const cvReady = await stabilizeAfterCvUpload(page);
        await report(
          item.jobKey,
          cvReady.nextReady ? 'CV-steg klart — nästa är aktiv' : 'CV uppladdat men nästa blev inte aktiv',
          `${cvReady.radioChecked} radio/samtycke valt`,
        );
      }
      if (fileHandles.length > 0 && cvUploaded === 0) {
        allMissing.push({ label: 'CV', reason: 'cv_upload_failed_or_missing', required: true });
      }

      if (stagehand && !requiresHumanTruth(domMissing)) {
        const assisted = await stagehandAssist({
          stagehand,
          page,
          item,
          purpose: 'prepare_form',
          provider,
          detail: `${fields.length} fields before submit/next`,
        });
        if (assisted.attempted) {
          const afterAssistSweep = await autonomousDomSweep(page, item);
          if (afterAssistSweep) await report(item.jobKey, 'Autonom efterfyllning efter Playground', `${afterAssistSweep} standardfält/samtycken/dropdowns`);
          domMissing = await requiredStillMissing(page);
        }
      }

      if (domMissing.length > 0 && !requiresHumanTruth(domMissing)) {
        const aggressiveFilled = await aggressiveAutofillRequired(page);
        if (aggressiveFilled.length) {
          fillResult.filled.push(...aggressiveFilled);
          allFilled.push(...aggressiveFilled.map((f) => ({ ...f, label: `Steg ${step} aggressiv fallback: ${f.label}` })));
          await report(
            item.jobKey,
            'Aggressiv superagent fyllde obligatoriska fält',
            summarizeFilled(aggressiveFilled) ?? `${aggressiveFilled.length} fält`,
          );
          const afterAggressiveSweep = await autonomousDomSweep(page, item);
          if (afterAggressiveSweep) {
            sweepCount += afterAggressiveSweep;
            await report(item.jobKey, 'Autonom efterfyllning efter aggressiv fallback', `${afterAggressiveSweep} standardfält/samtycken/dropdowns`);
          }
          domMissing = await requiredStillMissing(page);
        }
      }
      allMissing.push(...domMissing);

      const stepMissing = domMissing.length + (fileHandles.length > 0 && cvUploaded === 0 ? 1 : 0);
      const stepFilledCount = fillResult.filled.length + sweepCount + cvUploaded;
      stageReport.push({
        step,
        url: page.url(),
        provider,
        pageKind: classification.pageKind,
        fields: fields.length,
        uploads: fileHandles.length,
        missing: stepMissing,
      });

      if (fields.length > 0 && stepFilledCount === 0 && stepMissing === 0) {
        await report(item.jobKey, 'Inga obligatoriska fält kvar — fortsätter', `${fields.length} synliga fält behövde ingen säker fyllning på detta steg`);
      }

      if (fields.length > 0 && stepFilledCount === 0 && stepMissing > 0) {
        const missing = fields.map((field) => ({
          label: field.label || field.name,
          name: field.name,
          reason: 'no_answer_generated_or_field_not_fillable',
          required: Boolean(field.required),
        }));
        const reason = `0 of ${fields.length} detected field(s) filled; refusing to advance blindly`;
        await report(item.jobKey, 'Fyllning misslyckades — går inte vidare blint', reason);
        await softEscalate({
          item,
          phase: 'ZERO_FIELDS_FILLED',
          reason,
          page,
          provider,
          stageReport,
          diagnostics: { missing, fields },
        });
        return;
      }

      if (stepMissing > 0) {
        const reason = `${stepMissing} required field(s) missing`;
        await report(item.jobKey, requiresHumanTruth(allMissing) ? 'Behöver sann information' : 'Obligatoriska fält saknas', reason);
        await requestProfileFields(item.jobKey, domMissing);
        if (requiresHumanTruth(allMissing)) {
          await parkWaitpoint({
            item,
            kind: 'ANSWER_QUESTION',
            summary: `Workern saknar sann information som inte bör gissas. Fyll i detta en gång så kan profilen återanvända svaret framåt.`,
            filled: allFilled,
            missing: allMissing,
            provider,
            stageReport,
          });
          await reportTask(item, 'BLOCKED_HUMAN', 'MISSING_TRUTHFUL_INFORMATION', {
            provider,
            stageReport,
            lastError: reason,
          });
        } else {
          const assisted = await stagehandAssist({
            stagehand,
            page,
            item,
            purpose: 'fill_missing',
            provider,
            detail: reason,
          });
          if (assisted.progressed) {
            const stillMissing = await requiredStillMissing(page);
            if (stillMissing.length === 0) {
              await report(item.jobKey, 'Playground-assist fyllde saknade fält', 'Fortsätter ansökningsflödet.');
              continue;
            }
          }
          await softEscalate({
            item,
            phase: 'MISSING_REQUIRED_FIELDS',
            reason,
            page,
            provider,
            stageReport,
            diagnostics: { missing: allMissing },
          });
        }
        return;
      }

      const hasNext = await hasAction(page, NEXT_ACTIONS);
      const stepSignature = [
        page.url(),
        classification.provider,
        classification.pageKind,
        fields.length,
        fileHandles.length,
        stepFilledCount,
        stepMissing,
        hasNext ? 'next' : 'no-next',
      ].join('|');
      const signatureCount = (repeatedStepSignatures.get(stepSignature) ?? 0) + 1;
      repeatedStepSignatures.set(stepSignature, signatureCount);
      if (signatureCount >= 3 && stepFilledCount === 0 && stepMissing === 0 && hasNext) {
        const reason = `same empty form step repeated ${signatureCount} times (${fields.length} visible fields, no required fields filled)`;
        await report(item.jobKey, 'Tom steg-loop upptäckt', reason);
        await softEscalate({
          item,
          phase: 'EMPTY_FORM_STEP_LOOP',
          reason,
          page,
          provider,
          stageReport,
          diagnostics: {
            currentUrl: page.url(),
            fields,
            signatureCount,
          },
        });
        return;
      }
      if (hasNext) {
        await report(item.jobKey, `Steg ${step} klart — fortsätter`);
        await clickAction(page, NEXT_ACTIONS);
        await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
        continue;
      }

      const hasSubmit = await hasSubmitCandidate(page);
      const formComplete = allMissing.length === 0 && !classification.blockers.length;
      const mayAutoSubmit = Boolean(item.autoSubmit) || Boolean(item.readyToSubmit);
      const submitNow = formComplete && mayAutoSubmit;
      if (submitNow) {
        const requiredFileEmpty = await page.evaluate(() => {
          const visible = (el: Element) => {
            const r = el.getBoundingClientRect();
            const s = window.getComputedStyle(el);
            return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
          };
          return (Array.from(document.querySelectorAll('input[type=file]')) as HTMLInputElement[])
            .some((i) => (i.required || i.getAttribute('aria-required') === 'true' || /\*/.test(i.closest('label,div')?.textContent || ''))
              && (!i.files || i.files.length === 0)
              && (visible(i) || visible(i.closest('label,div,fieldset') ?? i)));
        }).catch(() => false);
        if (requiredFileEmpty) {
          const reattached = await uploadCv(item.jobKey, item.userId, [], page).catch(() => 0);
          if (reattached > 0) {
            await report(item.jobKey, 'CV återbifogat före submit', 'Obligatoriskt filfält var tomt — löst innan ansökan skickas.');
          } else {
            allMissing.push({ label: 'CV (obligatorisk fil)', reason: 'required_file_not_attached', required: true });
            await report(item.jobKey, 'Obligatoriskt CV-fält kunde inte bevisas bifogat', 'Skickar inte halvfärdig ansökan — eskalerar istället.');
            await softEscalate({
              item,
              phase: 'REQUIRED_CV_NOT_ATTACHED',
              reason: 'required file input still empty after bulletproof re-attach',
              page,
              provider,
              stageReport,
              diagnostics: { missing: allMissing },
            });
            return;
          }
        }
        const claim = await api<{ ok: boolean; reason?: string }>('/api/worker/claim-submit', {
          method: 'POST',
          body: JSON.stringify({ jobKey: item.jobKey, auto: Boolean(item.autoSubmit) }),
        });
        if (claim.ok) {
          await report(item.jobKey, item.autoSubmit ? 'Skickar ansökan (autopilot)' : 'Skickar ansökan');
          const answers = await snapshotFormAnswers(page);
          if (answers.length) answerSnapshots.set(item.jobKey, answers);
          const beforeUrl = page.url();
          const submit = await clickSubmit(page);
          if (submit.clicked) {
            await report(item.jobKey, 'Submit klickad', submit.strategy);
            await page.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {});
            const verified = await verifySubmitted(page, beforeUrl);
            let softVerified = false;
            if (!verified) {
              softVerified = await softSubmitSuccess(page);
            }
            let listVerified = false;
            if (!verified && !softVerified && (await visibleValidationErrors(page)).length === 0) {
              listVerified = await verifyViaApplicationsList(page, item.title);
              if (listVerified) await report(item.jobKey, 'Verifierad via portalens ansökningslista', 'Jobbet syns under Mina ansökningar.');
            }
            if (verified || softVerified || listVerified) {
              await api('/api/worker/submitted', {
                method: 'POST',
                body: JSON.stringify({ jobKey: item.jobKey, externalRef: page.url() }),
              });
              await reportTask(item, 'SUBMITTED_VERIFIED', listVerified ? 'SUBMITTED_VERIFIED_APPLICATIONS_LIST' : softVerified ? 'SUBMITTED_FORM_CONSUMED' : 'SUBMITTED_VERIFIED', {
                provider,
                stageReport,
              });
              await report(item.jobKey, listVerified ? 'Skickade ansökan (bekräftad i ansökningslistan)' : softVerified ? 'Skickade ansökan (formuläret försvann — klart)' : 'Skickade ansökan (bekräftad)', page.url());
            } else {
              const validationErrors = await visibleValidationErrors(page);
              if (validationErrors.length > 0) {
                await report(item.jobKey, 'Submit stoppades av validering', validationErrors.join(' · ').slice(0, 260));
              }
              const repaired = await stagehandAssist({
                stagehand,
                page,
                item,
                purpose: validationErrors.length > 0 ? 'repair_after_submit' : 'submit',
                provider,
                detail: validationErrors.length > 0 ? validationErrors.join(' · ').slice(0, 240) : 'no success signal after first submit',
              });
              if (repaired.attempted) {
                await page.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {});
                await page.waitForTimeout(2000);
                const verifiedAfterRepair = await verifySubmitted(page, beforeUrl);
                if (verifiedAfterRepair) {
                  await api('/api/worker/submitted', {
                    method: 'POST',
                    body: JSON.stringify({ jobKey: item.jobKey, externalRef: page.url() }),
                  });
                  await reportTask(item, 'SUBMITTED_VERIFIED', validationErrors.length > 0 ? 'SUBMITTED_VERIFIED_AFTER_REPAIR' : 'SUBMITTED_VERIFIED_STAGEHAND', {
                    provider,
                    stageReport,
                  });
                  await report(item.jobKey, 'Skickade ansökan (bekräftad efter Playground)', page.url());
                  return;
                }
              }
              const delegated = await stagehandAssist({
                stagehand,
                page,
                item,
                purpose: 'full_apply',
                provider,
                detail: 'delegated Browserbase agent fallback after unverified submit',
              });
              if (delegated.attempted) {
                await page.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {});
                await page.waitForTimeout(2500);
                const verifiedAfterDelegation = await verifySubmitted(page, beforeUrl);
                if (verifiedAfterDelegation) {
                  await api('/api/worker/submitted', {
                    method: 'POST',
                    body: JSON.stringify({ jobKey: item.jobKey, externalRef: page.url() }),
                  });
                  await reportTask(item, 'SUBMITTED_VERIFIED', 'SUBMITTED_VERIFIED_DELEGATED_BROWSERBASE_AGENT', {
                    provider,
                    stageReport,
                  });
                  await report(item.jobKey, 'Skickade ansökan (bekräftad via Browserbase-agent)', page.url());
                  return;
                }
              }
              if (validationErrors.length > 0) {
                const localOwned = await runLocalStagehandOwnedFullApply({
                  item,
                  provider,
                  stageReport,
                  reason: `submit validation unresolved: ${validationErrors.join(' · ').slice(0, 180)}`,
                });
                if (localOwned.submitted) return;
                if (!localOwned.clickedSubmit) {
                  const skyvern = await runSkyvernFallback({
                    item,
                    provider,
                    stageReport,
                    reason: localOwned.reason
                      ? `submit unverified after local Stagehand: ${localOwned.reason}`
                      : 'submit validation unresolved',
                  });
                  if (skyvern.submitted || skyvern.clickedSubmit) return;
                }
              }
              const finalValidationErrors = await visibleValidationErrors(page);
              if (finalValidationErrors.length > 0) {
                const finalMissing = await requiredStillMissing(page);
                const reason = `submit validation unresolved: ${finalValidationErrors.join(' · ').slice(0, 240)}`;
                await api('/api/worker/submit-failed', {
                  method: 'POST',
                  body: JSON.stringify({ jobKey: item.jobKey, reason }),
                }).catch(() => {});
                await deadLetter(item.jobKey, 'submit_validation_unresolved', reason, await capture(page, {
                  applyUrl: item.applyUrl,
                  provider,
                  stageReport,
                  validationErrors,
                  finalValidationErrors,
                  finalMissing,
                }));
                if (requiresHumanTruth(finalMissing)) {
                  await parkWaitpoint({
                    item,
                    kind: 'ANSWER_QUESTION',
                    summary: `Portalen kräver ett steg som inte kan skapas från sparad profil: ${finalMissing.map((field) => field.label).join(' · ').slice(0, 260)}`,
                    filled: allFilled,
                    missing: finalMissing,
                    provider,
                    stageReport,
                  }).catch(() => null);
                  await reportTask(item, 'BLOCKED_HUMAN', 'REQUIRED_HUMAN_INPUT_AFTER_SUBMIT', {
                    provider,
                    stageReport,
                    lastError: reason,
                  });
                  await report(item.jobKey, 'Exakt komplettering krävs', finalMissing.map((field) => field.label).join(' · ').slice(0, 240));
                } else {
                  await requestProfileFields(item.jobKey, finalMissing);
                  await reportTask(item, 'RETRY_SCHEDULED', 'SUBMIT_VALIDATION_RETRY', {
                    provider,
                    stageReport,
                    lastError: reason,
                  });
                  await report(item.jobKey, 'Validering kvar — återköar autonomt', finalValidationErrors.join(' · ').slice(0, 240));
                }
                return;
              }
              await deadLetter(item.jobKey, 'submit_unverified', 'submit clicked but no success signal detected', await capture(page, {
                applyUrl: item.applyUrl,
                provider,
                stageReport,
                validationErrors,
                finalValidationErrors,
              }));
              await api('/api/worker/unverified-submission', {
                method: 'POST',
                body: JSON.stringify({
                  jobKey: item.jobKey,
                  externalRef: page.url(),
                  reason: finalValidationErrors.length > 0
                    ? `submit validation unresolved: ${finalValidationErrors.join(' · ').slice(0, 240)}`
                    : 'submit clicked but no success signal detected',
                }),
              }).catch(() => {});
              await reportTask(item, 'SUBMIT_UNVERIFIED', 'SUBMIT_CLICKED_UNVERIFIED', {
                provider,
                stageReport,
                lastError: finalValidationErrors.length > 0
                  ? `submit validation unresolved: ${finalValidationErrors.join(' · ').slice(0, 240)}`
                  : 'submit clicked but no success signal detected',
              });
              await report(
                item.jobKey,
                'Submit klickad men inte verifierad',
                finalValidationErrors.length > 0
                  ? `Validering kvar: ${finalValidationErrors.join(' · ').slice(0, 220)}`
                  : 'Jobbet markerades inte som ansökt. Diagnostik sparad för patch/retry.',
              );
            }
            return;
          }
          const reason = 'submit button not found after authorize';
          const assistedSubmit = await stagehandAssist({
            stagehand,
            page,
            item,
            purpose: 'submit',
            provider,
            detail: reason,
          });
          if (assistedSubmit.progressed) {
            await page.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {});
            const verified = (await verifySubmitted(page, beforeUrl)) || (await softSubmitSuccess(page));
            if (verified) {
              await api('/api/worker/submitted', {
                method: 'POST',
                body: JSON.stringify({ jobKey: item.jobKey, externalRef: page.url() }),
              });
              await reportTask(item, 'SUBMITTED_VERIFIED', 'SUBMITTED_VERIFIED_STAGEHAND', {
                provider,
                stageReport,
              });
              await report(item.jobKey, 'Skickade ansökan (bekräftad via Playground-assist)', page.url());
              return;
            }
            const delegated = await stagehandAssist({
              stagehand,
              page,
              item,
              purpose: 'full_apply',
              provider,
              detail: 'delegated Browserbase agent fallback after Stagehand submit',
            });
            if (delegated.attempted) {
              await page.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {});
              await page.waitForTimeout(2500);
              const verifiedAfterDelegation = await verifySubmitted(page, beforeUrl);
              if (verifiedAfterDelegation) {
                await api('/api/worker/submitted', {
                  method: 'POST',
                  body: JSON.stringify({ jobKey: item.jobKey, externalRef: page.url() }),
                });
                await reportTask(item, 'SUBMITTED_VERIFIED', 'SUBMITTED_VERIFIED_DELEGATED_BROWSERBASE_AGENT', {
                  provider,
                  stageReport,
                });
                await report(item.jobKey, 'Skickade ansökan (bekräftad via Browserbase-agent)', page.url());
                return;
              }
            }
            const submitRejectionErrors = await visibleValidationErrors(page);
            if (submitRejectionErrors.length > 0) {
              const localOwned = await runLocalStagehandOwnedFullApply({
                item,
                provider,
                stageReport,
                reason: `stagehand submit rejected by validation: ${submitRejectionErrors.join(' · ').slice(0, 180)}`,
              });
              if (localOwned.submitted) return;
              if (!localOwned.clickedSubmit) {
                const skyvern = await runSkyvernFallback({
                  item,
                  provider,
                  stageReport,
                  reason: localOwned.reason
                    ? `submit button/stagehand submit did not verify: ${localOwned.reason}`
                    : 'submit button/stagehand submit did not produce a success signal',
                });
                if (skyvern.submitted || skyvern.clickedSubmit) return;
              }
            }
            const finalValidationErrors = await visibleValidationErrors(page);
            await deadLetter(item.jobKey, 'stagehand_submit_unverified', 'stagehand submit action ran but no success signal detected', await capture(page, {
              applyUrl: item.applyUrl,
              provider,
              stageReport,
              finalValidationErrors,
            }));
            await api('/api/worker/unverified-submission', {
              method: 'POST',
              body: JSON.stringify({
                jobKey: item.jobKey,
                externalRef: page.url(),
                reason: finalValidationErrors.length > 0
                  ? `stagehand submit validation unresolved: ${finalValidationErrors.join(' · ').slice(0, 240)}`
                  : 'stagehand submit action ran but no success signal detected',
              }),
            }).catch(() => {});
            await reportTask(item, 'SUBMIT_UNVERIFIED', 'STAGEHAND_SUBMIT_UNVERIFIED', {
              provider,
              stageReport,
              lastError: finalValidationErrors.length > 0
                ? `stagehand submit validation unresolved: ${finalValidationErrors.join(' · ').slice(0, 240)}`
                : 'stagehand submit action ran but no success signal detected',
            });
            await report(
              item.jobKey,
              'Playground-assist klickade submit men verifiering saknas',
              finalValidationErrors.length > 0
                ? `Validering kvar: ${finalValidationErrors.join(' · ').slice(0, 220)}`
                : 'Markerar inte som ansökt förrän portalbekräftelse finns.',
            );
            return;
          }
          await api('/api/worker/submit-failed', { method: 'POST', body: JSON.stringify({ jobKey: item.jobKey, reason }) }).catch(() => {});
          await report(item.jobKey, 'Submit-knapp saknas efter godkännande', reason);
          await softEscalate({
            item,
            phase: 'SUBMIT_BUTTON_NOT_FOUND',
            reason,
            page,
            provider,
            stageReport,
          });
          return;
        }
        await report(item.jobKey, 'Submit ej auktoriserad ännu', claim.reason);
      }

      if (hasSubmit) {
        if (formComplete && !mayAutoSubmit) {
          // The form is fully filled but the user has not (yet) confirmed submit.
          // Park as BLOCKED_HUMAN so the waitpoint resolution re-queues the task
          // and the next run can resume from the already-completed fill.
          await reportTask(item, 'BLOCKED_HUMAN', 'CONFIRM_SUBMIT', {
            provider,
            stageReport,
            lastError: 'Awaiting user confirmation before final submit',
          });
          await report(item.jobKey, 'Pausad för submit-bekräftelse', `${allFilled.length} fält ifyllda — väntar på användarbekräftelse`);
          return;
        }
        const reason = 'submit mandate missing';
        await softEscalate({
          item,
          phase: 'SUBMIT_CONFIRMATION_REQUIRED',
          reason,
          page,
          provider,
          stageReport,
        });
        await report(item.jobKey, 'Ifylld men saknar submitmandat', `${allFilled.length} fält ifyllda`);
        return;
      }

      const reason = 'form step completed but neither next nor submit was found';
      const assistedAdvance = await stagehandAssist({
        stagehand,
        page,
        item,
        purpose: 'advance',
        provider,
        detail: reason,
      });
      if (assistedAdvance.progressed) continue;
      await softEscalate({
        item,
        phase: 'NAVIGATION_STUCK',
        reason,
        page,
        provider,
        stageReport,
      });
      return;
    }

    const reason = `max form steps reached (${MAX_FORM_STEPS})`;
    await softEscalate({
      item,
      phase: 'MAX_FORM_STEPS',
      reason,
      page,
      provider,
      stageReport,
    });
    return;
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'error';
    log.error({ message: 'process job error', jobKey: item.jobKey, error: msg });
    await deadLetter(item.jobKey, 'unexpected', msg, await capture(page, { applyUrl: item.applyUrl }));
    await reportFailed(item.jobKey, msg);
    await reportTask(item, 'RETRY_SCHEDULED', 'UNEXPECTED_ERROR', {
      provider: providerForUrl(item.applyUrl),
      lastError: msg,
    });
  } finally {
    if (stagehand) await stagehand.close({ force: true }).catch(() => {});
    await page.close().catch(() => {});
    if (perJob) await perJob.close().catch(() => {});
    cleanupCvTempFiles();
    await flushReports().catch(() => {});
  }
}

export async function processJob(shared: BrowserContext | null, item: QueueItem): Promise<void> {
  inFlight++;
  try {
    return await processJobImpl(shared, item);
  } finally {
    inFlight--;
  }
}

async function reportMetricsIfDue(): Promise<void> {
  if (METRICS_INTERVAL_MS <= 0) return;
  const now = Date.now();
  if (now - lastMetricsReportAt < METRICS_INTERVAL_MS) return;
  lastMetricsReportAt = now;
  await reportWorkerMetrics(inFlight, WORKER_ID);
}

// ── Poll loop ──────────────────────────────────────────────────────────────

export async function tick(shared: Session | null): Promise<Session | null> {
  if (shuttingDown) return shared;
  try {
    await maintenanceSweepIfDue();
    void sweepGmailConfirmationsIfDue();
    void sendDigestIfDue();
    void triggerAgentIfDue();
    await refreshRuntimeSettingsIfDue();
    if (inQuietHours()) { idleLog(`[discreet] Tysta timmar (${QUIET_HOURS}) — pausar ansökningar, jobb ligger kvar i kön.`); return shared; }
    if (dailyCapReached()) { idleLog(`[discreet] Dagligt tak (${getDailyApplyCap()}) ansökningar nått — pausar till imorgon.`); return shared; }
    let queue: QueueItem[] = [];
    try {
      const claimed = await api<{ queue: QueueItem[] }>(`/api/worker/apply-tasks/claim?limit=${WORKER_CONCURRENCY}`, {
        headers: { 'x-worker-id': WORKER_ID },
      });
      queue = claimed.queue;
      if (queue.length === 0) {
        const legacy = await api<{ queue: QueueItem[] }>('/api/worker/queue');
        queue = legacy.queue;
      }
    } catch (e) {
      log.error({ message: 'durable task claim failed, falling back to legacy queue', error: e });
      const legacy = await api<{ queue: QueueItem[] }>('/api/worker/queue');
      queue = legacy.queue;
    }
    if (queue.length === 0) {
      const n = Date.now();
      if (n - lastIdleLog > 10 * 60 * 1000) {
        lastIdleLog = n;
        let why = '';
        try {
          const d = await api<{ taskStatus?: { status: string; _count: { _all: number } }[] }>('/api/worker/apply-diagnostics');
          const t: Record<string, number> = {};
          for (const r of d.taskStatus ?? []) t[r.status] = (t[r.status] ?? 0) + (r._count?._all ?? 0);
          const parts: string[] = [];
          if (t.SUBMIT_UNVERIFIED) parts.push(`${t.SUBMIT_UNVERIFIED} inskickade väntar på verifiering/din granskning`);
          if (t.BLOCKED_HUMAN) parts.push(`${t.BLOCKED_HUMAN} väntar på din portal-inloggning`);
          if (t.QUEUED) parts.push(`${t.QUEUED} köade (cooldown/lease)`);
          if (t.FAILED) parts.push(`${t.FAILED} gav upp (stängda/döda formulär)`);
          if (parts.length) why = ` Läget: ${parts.join(' · ')}.`;
        } catch { /* diagnostics is best-effort */ }
        log.info(`[status] Vaken — inga applybara jobb just nu.${why} Fyll på med "Kör agenten" eller godkänn fler i appen.`);
      }
      return shared;
    }
    log.info(`Plockade ${queue.length} jobb. Samtidighet: ${WORKER_CONCURRENCY}.`);
    let batchSession = shared;
    let batchContext = shared?.context ?? null;
    if (!batchContext && !useBrowserbase) {
      try {
        batchSession = await acquire(HEADLESS);
        batchContext = batchSession.context;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await Promise.all(queue.map((item) => reportTask(item, 'RETRY_SCHEDULED', 'LOCAL_BROWSER_START_FAILED', {
          provider: providerForUrl(item.applyUrl),
          lastError: message,
        })));
        log.error({ message: '[browser-on-demand] Kunde inte starta Chromium', error: message });
        return shared;
      }
    }
    for (let i = 0; i < queue.length; i += WORKER_CONCURRENCY) {
      const batch = queue.slice(i, i + WORKER_CONCURRENCY);
      const results = await Promise.allSettled(
        batch.map(async (item) => {
          try {
            const budget = await checkBudget(item.applyRunId ?? 'worker');
            if (!budget.withinBudget || budget.tight) {
              log.warn({
                message: 'Budget cap reached, skipping job',
                jobKey: item.jobKey,
                metadata: {
                  runId: item.applyRunId ?? 'worker',
                  reason: 'budget cap reached',
                  runUsd: budget.runUsd,
                  runCap: budget.runCap,
                  dayUsd: budget.dayUsd,
                  dayCap: budget.dayCap,
                },
              });
              await reportTask(item, 'RETRY_SCHEDULED', 'BUDGET_EXHAUSTED', {
                reason: 'budget cap reached',
              });
              return;
            }
          } catch (e) {
            log.warn({ message: 'Budget check failed, proceeding without kill-switch', jobKey: item.jobKey, error: e });
          }
          return processJob(batchContext, item);
        }),
      );
      results.forEach((result, idx) => {
        if (result.status === 'rejected') {
          log.error({ message: 'processJob rejected', jobKey: batch[idx]?.jobKey, error: result.reason });
        }
      });
    }
    return batchSession;
  } catch (err) {
    log.error({ message: 'tick error', error: err });
    return shared;
  } finally {
    await reportMetricsIfDue();
  }
}

// ── Login mode ─────────────────────────────────────────────────────────────

async function runLogin(): Promise<void> {
  if (useBrowserbase) {
    const bb = new Browserbase({ apiKey: BB_API_KEY });
    let contextId = BB_CONTEXT_ID;
    if (!contextId) {
      const ctx = await bb.contexts.create(browserbaseProject());
      contextId = ctx.id;
      console.log(`\nCreated a persistent context. Set this env on the worker:\n  BROWSERBASE_CONTEXT_ID=${contextId}\n`);
    }
    const session = await bb.sessions.create({
      ...browserbaseProject(),
      keepAlive: true,
      browserSettings: { context: { id: contextId, persist: true } },
    });
    const dbg = await bb.sessions.debug(session.id);
    console.log('Open this live view and sign in to the sites you apply through (LinkedIn, etc.):');
    console.log(`  ${dbg.debuggerFullscreenUrl}\n`);
    console.log('When done, stop this process (Ctrl-C). The logins persist on the context.');
    await new Promise<void>(() => {}); // keep the session alive until Ctrl-C
    return;
  }
  console.log('Login mode — a browser will open. Sign in to the sites you apply through, then close it.');
  const { context } = await acquire(false);
  for (const url of LOGIN_URLS) {
    const page = await context.newPage();
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
  }
  await new Promise<void>((resolve) => context.on('close', () => resolve()));
  console.log('Login session saved.');
}

// ── Graceful shutdown ──────────────────────────────────────────────────────

export async function shutdown(signal?: string): Promise<number> {
  if (shuttingDown && shutdownPromise) return shutdownPromise;
  shuttingDown = true;
  shutdownPromise = (async () => {
    if (signal) log.info(`[shutdown] received ${signal}, finishing in-flight jobs...`);
    const start = Date.now();
    while (inFlight > 0 && Date.now() - start < SHUTDOWN_TIMEOUT_MS) {
      await sleep(100);
    }
    if (inFlight > 0) {
      log.error({ message: `[shutdown] timeout reached with ${inFlight} in-flight job(s); force exiting.` });
    }
    if (sharedSession) {
      try { await sharedSession.close(); } catch { /* ignore */ }
      sharedSession = null;
    }
    try { await flushWorkerState(); } catch { /* ignore */ }
    try { await flushReports(); } catch { /* ignore */ }
    return inFlight > 0 ? 1 : 0;
  })();
  return shutdownPromise;
}

// ── Main ───────────────────────────────────────────────────────────────────

async function main() {
  process.on('unhandledRejection', (e) => log.error({ message: 'unhandledRejection', error: e }));
  process.on('uncaughtException', (e) => log.error({ message: 'uncaughtException', error: e }));

  if (LOGIN_MODE) {
    process.on('SIGTERM', () => { console.log('[login] SIGTERM ignored'); });
    await runLogin();
    return;
  }

  process.on('SIGTERM', () => { void shutdown('SIGTERM').then((code) => process.exit(code)); });
  process.on('SIGINT', () => { void shutdown('SIGINT').then((code) => process.exit(code)); });

  try {
    await initWorkerState();
  } catch (e) {
    log.error({ message: '[main] Failed to init worker state', error: e });
  }
  console.log(
    `Nexus apply worker started. App: ${APP_URL}. Poll: ${POLL_INTERVAL_MS}ms. ` +
    `Metrics: ${METRICS_INTERVAL_MS}ms. ` +
    `Browser: ${APPLY_BROWSER_MODE === 'tiered'
      ? `tiered local-first${useBrowserbase && BROWSERBASE_ESCALATION_ENABLED ? ' + Browserbase fallback' : ''}`
      : useBrowserbase
        ? 'Browserbase (cloud, per-user)'
        : REQUIRE_BROWSERBASE
          ? 'Browserbase REQUIRED but not configured'
          : `local (${USER_DATA_DIR})`}.`,
  );

  if (METRICS_INTERVAL_MS > 0) {
    setInterval(() => {
      void reportMetricsIfDue();
    }, METRICS_INTERVAL_MS);
  }

  while (!shuttingDown) {
    sharedSession = await tick(sharedSession);
    if (shuttingDown) break;
    await sleep(POLL_INTERVAL_MS);
  }
  const code = await shutdown();
  process.exit(code);
}

if (IS_MAIN) {
  main();
}
