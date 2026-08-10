/**
 * Nexus apply worker — Orchestration layer.
 *
 * All browser mechanics, form handling, AI agents, and reporting live in the
 * ./modules/ directory. This file is the thin orchestration layer: poll loop,
 * job processing dispatch, scheduler functions, and runtime settings.
 */
import os from 'node:os';
import type { BrowserContext, Response } from 'playwright';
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
import { heartbeat, startHeartbeat, stopHeartbeat } from './modules/heartbeat.js';
import { setMissionAwake, stopMissionAwake } from './modules/power.js';
import {
  report,
  reportTask,
  reportSkipped,
  reportFailed,
  deadLetter,
  capture,
  flushReports,
  getApplySessionCookies,
} from './modules/reporter.js';

// ── Browser session ────────────────────────────────────────────────────────
import {
  acquire,
  sleep,
  localProfileKey,
  browserExecutableReady,
  HEADLESS,
  USER_DATA_DIR,
} from './modules/browser-session.js';

// ── URL utilities ──────────────────────────────────────────────────────────
import {
  normalizeApplyUrl,
  providerForUrl,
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
  SUBMIT_ACTIONS,
} from './modules/form-extractor.js';

// ── Form filling ───────────────────────────────────────────────────────────
import {
  fill,
  clickAction,
  reconcileRadiosAndConsent,
  autonomousDomSweep,
  localBestEffortAnswers,
  mergeGroundedAnswers,
  missingRequiredBeforeDom,
  summarizeFilled,
  requiredStillMissing,
} from './modules/form-filler.js';

// ── Stagehand ──────────────────────────────────────────────────────────────
import {
  createStagehandClient,
  acquireStagehandOwnedSession,
  stagehandAssist,
  dismissCookieBanner,
} from './modules/stagehand.js';
import { acquireBrowserLease, type BrowserLeaseHandle } from './modules/browser-lease.js';
import { BrowserActionBroker, installNavigationGuard } from './modules/browser-action-broker.js';
import { executeSubmissionCommit } from './modules/submit-executor.js';
import { resumeEmailVerification } from './modules/verification.js';
import { canSubmit } from './modules/autonomy-policy.js';
import { runtimeGate } from './modules/runtime-gate.js';

// ── Skyvern ────────────────────────────────────────────────────────────────
import {
  reconcileLocalSkyvernOrphans,
  runSkyvernFallback,
} from './modules/skyvern.js';
import { requestEngineCapability, stagehandRuntimeEnabled, skyvernRuntimeEnabled } from './modules/pilot-gate.js';

// ── CV handler ─────────────────────────────────────────────────────────────
import { uploadCv, stabilizeAfterCvUpload, cleanupCvTempFiles } from './modules/cv-handler.js';
import { acceptRequiredPortalTerms } from './modules/terms-handler.js';
import { recordFilledFieldAudits } from './modules/field-audit.js';

// ── Submit & auth ──────────────────────────────────────────────────────────
import {
  attemptAccountAutomation,
  parkWaitpoint,
  waitForWaitpointResolution,
  softEscalate,
  tryEmailFallback,
  applyDiscoveredEmail,
  requestProfileFields,
  requiresHumanTruth,
  markHardWalled,
  hardWallRemainingMs,
  MAX_RETRIES,
  MAX_FORM_STEPS,
} from './modules/submit-auth.js';

// ── Verification ───────────────────────────────────────────────────────────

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
// The local Mac runtime has one persistent candidate profile. Parallel browser
// tasks would race cookies and form state, so local execution is deliberately 1.
const WORKER_CONCURRENCY = 1;
const SHUTDOWN_TIMEOUT_MS = Number(process.env.NEXUS_SHUTDOWN_TIMEOUT_MS ?? '30000');
const METRICS_INTERVAL_MS = Number(process.env.METRICS_INTERVAL_MS ?? '30000');
export const WORKER_ID = `${os.hostname()}-${process.pid}`;

// ── Shutdown state ─────────────────────────────────────────────────────────
let shuttingDown = false;
let inFlight = 0;
let lastMetricsReportAt = 0;
let sharedSession: Session | null = null;
let shutdownPromise: Promise<number> | null = null;

// ── Discreet mode: quiet hours ─────────────────────────────────────────────
// ── Idle logging ───────────────────────────────────────────────────────────
let lastIdleLog = 0;
function idleLog(msg: string): void {
  const n = Date.now();
  if (n - lastIdleLog > 10 * 60 * 1000) { lastIdleLog = n; log.info(msg); }
}

// ── Login mode constants ───────────────────────────────────────────────────
const LOGIN_MODE = process.argv.includes('--login') || process.env.LOGIN_MODE === 'true';
const IS_MAIN = Boolean(process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href);
const LOGIN_URLS = (process.env.LOGIN_URLS ?? '')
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

async function acquireLocalApplicationSession(item: QueueItem): Promise<Session> {
  const stagehandOwned = await acquireStagehandOwnedSession(item, HEADLESS);
  if (stagehandOwned) return stagehandOwned;
  return acquire(HEADLESS, undefined, 'local', localProfileKey(item));
}

export function hasDurableQueueBinding(item: QueueItem): boolean {
  const hash = /^[a-f0-9]{64}$/;
  return Boolean(
    item.userId
    && item.applyTaskId
    && item.applyRunId
    && item.workerId === WORKER_ID
    && Number.isSafeInteger(item.attemptCount)
    && Number(item.attemptCount) >= 1
    && Number.isSafeInteger(item.cancelEpoch)
    && Number(item.cancelEpoch) >= 0
    && item.policyHash
    && hash.test(item.policyHash)
    && item.factHash
    && hash.test(item.factHash)
    && (item.documentHash === null || item.documentHash === undefined || hash.test(item.documentHash)),
  );
}

async function processJobImpl(shared: BrowserContext | null, item: QueueItem, browserLease: BrowserLeaseHandle): Promise<void> {
  cleanupCvTempFiles();
  browserLease.assertActive();
  const wallLeft = hardWallRemainingMs(item.jobKey);
  if (wallLeft > 0) {
    await report(item.jobKey, 'Hoppar över — parkerad',
      `Fastnade på inloggning/CAPTCHA tidigare; återförsöker om ~${Math.round(wallLeft / 60000)} min. Koppla sessionen (Profil → Inloggningar) så går den igenom direkt.`);
    await reportTask(item, 'BLOCKED_HUMAN', 'HARD_WALL_COOLDOWN', { provider: providerForUrl(item.applyUrl) });
    return;
  }
  log.info({ message: `${item.title} @ ${item.company} → ${item.applyUrl}`, jobKey: item.jobKey });
  await reportTask(item, 'BROWSER_RUNNING', 'STARTING', { provider: providerForUrl(item.applyUrl) });

  let perJob: Session | null = null;
  let context: BrowserContext;
  if (shared) {
    context = shared;
  } else {
    perJob = await acquireLocalApplicationSession(item);
    context = perJob.context;
  }

  const actionBroker = new BrowserActionBroker({
    applyUrl: item.applyUrl,
    userId: item.userId,
    jobKey: item.jobKey,
    taskId: item.applyTaskId,
    attempt: item.attemptCount ?? 0,
    workerId: WORKER_ID,
    cancelEpoch: item.cancelEpoch ?? 0,
    allowedOrigins: item.allowedOrigins,
  });
  await installNavigationGuard(context, actionBroker);
  const stopIfRuntimePaused = async (phase: string): Promise<boolean> => {
    const gate = runtimeGate();
    if (gate.mode !== 'PAUSED') return false;
    await reportTask(item, 'RETRY_SCHEDULED', 'RUNTIME_PAUSED', {
      provider: providerForUrl(item.applyUrl),
      lastError: `Global pause kill-switch observed before ${phase}`,
    });
    await report(item.jobKey, 'Global paus aktiverad', `Stoppade jobbet säkert före ${phase}.`);
    return true;
  };

  try {
    await browserLease.setEngine(perJob?.engine === 'stagehand' ? 'STAGEHAND' : 'PLAYWRIGHT', perJob?.connectUrl);
  } catch (error) {
    if (perJob) await perJob.close().catch(() => {});
    throw error;
  }
  // Stagehand's initial target is the canonical tab. Reusing it is what keeps
  // deterministic Playwright and semantic Stagehand on the exact same page.
  let page = perJob?.stagehand
    ? context.pages()[0] ?? await context.newPage()
    : await context.newPage();
  let serverError = false;
  page.on('response', (response: Response) => {
    if (response.request().resourceType() === 'document' && response.status() >= 500) {
      serverError = true;
    }
  });
  let stagehand: StagehandClient | null = null;
  // A renewal failure is a hard authority loss, not a background warning. Tear
  // down the active engine immediately so a stale worker cannot keep clicking
  // while a newly fenced worker owns the same browser profile.
  const stopEngineOnLeaseLoss = () => {
    void (async () => {
      if (stagehand) await stagehand.close({ force: true }).catch(() => {});
      await page.close().catch(() => {});
      if (perJob) await perJob.close().catch(() => {});
    })();
  };
  browserLease.signal.addEventListener('abort', stopEngineOnLeaseLoss, { once: true });
  if (browserLease.signal.aborted) stopEngineOnLeaseLoss();
  const runSkyvernExclusive = async (args: { provider: string; stageReport: StageReport[]; reason: string }) => {
    if (await stopIfRuntimePaused('SKYVERN_START')) {
      return { attempted: false, submitted: false, reason: 'runtime_paused' };
    }
    const browserAddress = perJob?.connectUrl ?? null;
    if (!browserAddress) {
      return { attempted: false, submitted: false, reason: 'skyvern_same_session_cdp_missing' };
    }
    const sensitiveStatePresent = await page.evaluate(() => {
      const visible = (el: Element) => {
        const rect = el.getBoundingClientRect();
        const style = window.getComputedStyle(el);
        return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
      };
      const populatedField = Array.from(document.querySelectorAll('input, textarea, select, [contenteditable="true"]')).some((node) => {
        const field = node as HTMLInputElement | HTMLTextAreaElement;
        const type = ((field as HTMLInputElement).type || field.tagName).toLowerCase();
        if (type === 'file') return Boolean((field as HTMLInputElement).files?.length);
        if (!visible(field) || ['hidden', 'button', 'submit', 'checkbox', 'radio'].includes(type)) return false;
        return String(field.value ?? field.textContent ?? '').trim().length > 0;
      });
      if (populatedField) return true;
      const visibleText = String(document.body?.innerText ?? '').toLocaleLowerCase('sv-SE');
      return /\b(?:19|20)?\d{6}[-+]?\d{4}\b/.test(visibleText);
    }).catch(() => true);
    await report(item.jobKey, 'Byter browsermotor', 'Skyvern får exklusiv kontroll över samma pausade browser-session.');
    try {
      // Revalidate the lease/fence/task/cancel epoch before requesting the
      // Skyvern motor capability. The SET_ENGINE call is the confirmation that
      // the previous engine has stopped controlling the browser.
      await browserLease.setEngine('SKYVERN', browserAddress);
    } catch {
      return { attempted: false, submitted: false, reason: 'skyvern_handoff_engine_revalidation_failed' };
    }

    const skyvernCap = await requestEngineCapability(item, 'skyvern');
    if (!skyvernCap) {
      await browserLease.setEngine(perJob?.engine === 'stagehand' ? 'STAGEHAND' : 'PLAYWRIGHT', browserAddress);
      return { attempted: false, submitted: false, reason: 'skyvern_capability_denied' };
    }
    item.skyvernMotorCapability = skyvernCap;

    let result: Awaited<ReturnType<typeof runSkyvernFallback>> | null = null;
    try {
      result = await runSkyvernFallback({
        item,
        ...args,
        browserAddress,
        broker: actionBroker,
        sensitiveStatePresent,
        authoritySignal: browserLease.signal,
        page,
      });
      if (result.externalStateUnknown) {
        await reportTask(item, 'UNKNOWN_EXTERNAL_STATE', 'UNKNOWN_EXTERNAL_STATE', {
          provider: args.provider,
          stageReport: args.stageReport,
          lastError: result.reason ?? 'Skyvern external state unknown',
        });
      } else if (!result.submitted && !result.clickedSubmit && result.reason !== 'READY_FOR_COMMIT') {
        await reportTask(item, 'RETRY_SCHEDULED', 'SKYVERN_FALLBACK_INCOMPLETE', {
          provider: args.provider,
          stageReport: args.stageReport,
          lastError: result.reason ?? 'Skyvern prepare-only gav inget användbart resultat.',
        });
      }
      return result;
    } finally {
      if (!result?.externalStateUnknown) {
        await browserLease.setEngine(perJob?.engine === 'stagehand' ? 'STAGEHAND' : 'PLAYWRIGHT', browserAddress);
      }
    }
  };
  const escalate = (args: Omit<Parameters<typeof softEscalate>[0], 'session' | 'runSkyvern'>) =>
    softEscalate({ ...args, session: perJob, runSkyvern: runSkyvernExclusive });
  try {
    if (item.phase === 'INBOX_VERIFICATION_FOUND' || item.phase === 'MAINTENANCE_INBOX_VERIFICATION_FOUND') {
      await report(item.jobKey, 'Återupptar e-postverifiering', `fas: ${item.phase}`);
      await resumeEmailVerification({ item, page, broker: actionBroker, provider: providerForUrl(item.applyUrl) });
      return;
    }
    stagehand = await createStagehandClient(perJob, item);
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
    log.info({ message: `apply session cookies: count=${cookies.length} names=${cookies.map((c) => c.name).join(',')}`, jobKey: item.jobKey });
    if (cookies.length > 0) {
      try {
        await page.context().addCookies(cookies as Parameters<BrowserContext['addCookies']>[0]);
        await report(item.jobKey, 'Använder din inloggade session', `${cookies.length} cookies (${sessionProvider}) — ansöker som dig`);
      } catch {
        // cookie shape rejected — carry on.
      }
    }
    const browserLabel = perJob?.engine === 'stagehand'
      ? 'Stagehand + Playwright, samma session'
      : 'lokal Chromium';
    await report(item.jobKey, `Öppnade webbläsaren (${browserLabel})`, targetApplyUrl);
    let loaded = false;
    for (let attempt = 0; attempt <= MAX_RETRIES && !loaded; attempt++) {
      try {
        const response = await page.goto(targetApplyUrl, { waitUntil: 'domcontentloaded', timeout: 25_000 });
        const status = response?.status() ?? 'none';
        const finalUrl = page.url();
        const bodyLen = await page.evaluate(() => document.body?.innerHTML?.length ?? 0).catch(() => 0);
        log.info({ message: `page load: status=${status} url=${finalUrl} bodyLen=${bodyLen}`, jobKey: item.jobKey });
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
    // Stagehand is always prepare-only; Playwright owns the deterministic first step.
    // ── Multi-step form loop ──────────────────────────────────────────────
    const allFilled: FilledField[] = [];
    const allMissing: MissingField[] = [];
    const stageReport: StageReport[] = [];
    let provider = 'Generic';
    let zeroFieldApplyClicks = 0;
    let consecutiveEmptyFormSteps = 0;
    const repeatedStepSignatures = new Map<string, number>();

    for (let step = 1; step <= MAX_FORM_STEPS; step++) {
      if (await stopIfRuntimePaused(`FORM_STEP_${step}`)) return;
      await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
      await page.waitForTimeout(step === 1 ? 2500 : 1200);
      await acceptConsent(page, actionBroker);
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
        // A confirmation-looking page without this attempt's consumed grant can
        // be stale history or page copy. Preserve it as uncertain; never create
        // a verified intent retroactively.
        await api('/api/worker/unverified-submission', {
          method: 'POST',
          body: JSON.stringify({
            jobKey: item.jobKey,
            externalRef: page.url(),
            reason: 'confirmation_page_seen_without_bound_submission_grant',
          }),
        }).catch(() => {});
        // The server endpoint atomically parks the task and clears its lease.
        // A follow-up fenced task update would be stale by design.
        await report(item.jobKey, 'Möjlig tidigare ansökan upptäckt', 'Ingen ny submit görs och jobbet parkeras tills mottagandet kan korreleras.');
        return;
      }

      if (classification.blockers.includes('captcha') || classification.blockers.includes('login')) {
        const captcha = classification.blockers.includes('captcha');
        let authReason = '';
        if (captcha) {
          // CAPTCHA is an isolated waitpoint. Neither Stagehand nor Skyvern is
          // allowed to solve or work around it.
          authReason = 'captcha_blocked_human';
        }
        if (!captcha) {
          await report(item.jobKey, 'Försöker login/konto automatiskt', `${provider} · ${item.applyAccount?.autoCreate ? 'konto-skapande tillåtet' : 'login först'}`);
          const auth = await attemptAccountAutomation(page, item, actionBroker);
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
        if (!captcha && authNeedsCaptchaSolver) authReason = 'captcha_blocked_human';
        const hardAuth = /human_verification_required|verification|verifiering|2fa|mfa|bankid|magic link|code|kod|robot/i.test(authReason);
        if (!captcha && !hardAuth) {
          const reason = `login/account automation did not progress (${authReason || 'auth_needs_retry'})`;
          await report(item.jobKey, 'Login/konto kunde inte slutföras autonomt', reason);
          await escalate({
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

        await report(
          item.jobKey,
          captcha ? 'Pausad för CAPTCHA' : authIsEmailVerification ? 'Väntar på verifieringskod/magic-link' : 'Pausad för inloggning',
          hasLiveView ? 'Öppna live browser och tryck Done när det är löst.' : reason,
        );
        const waitpointId = await parkWaitpoint({
          item,
          kind: captcha ? 'SOLVE_CAPTCHA' : 'ANSWER_QUESTION',
          summary: captcha
            ? `${reason}. Jobbet är isolerat här; Nexus försöker aldrig kringgå kontrollen.`
            : authIsEmailVerification
            ? `${reason}. Klistra in verifieringskoden/magic-länken från din e-post här, så kör workern om med den. (Slipper du helt om du loggar in på "${provider}" i Profil → Inloggningar en gång.)`
            : `${reason}. BÄSTA LÖSNINGEN: logga in på "${provider}" en gång i Profil → Inloggningar — din session sparas och agenten ansöker som dig utan att fastna på login igen. Alternativt: öppna live browser, lös steget och tryck Done.`,
          filled: allFilled,
          missing: [{
            label: captcha ? 'CAPTCHA/robot-kontroll' : authIsEmailVerification ? 'Verifieringskod eller magic link från e-post/SMS' : 'Login/konto',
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
          await escalate({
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
            await applyDiscoveredEmail(
              item,
              embedded.applicationUrl,
              provider,
              stageReport,
              actionBroker,
              page.url(),
            );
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
          await clickAction(page, NEXT_ACTIONS, actionBroker, 'NEXT_STEP');
          await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
          await page.waitForTimeout(1200);
          continue;
        }

        // Review/summary page: no form fields to fill but the page may have a
        // final submit button. Try this before looking for an "Apply" action so
        // we don't accidentally click a header navigation link.
        const hasSubmit = await hasSubmitCandidate(page);
        const formComplete = allMissing.length === 0 && !classification.blockers.length;
        const mayAutoSubmit = canSubmit(item.autonomyPolicy, item.autoSubmit ?? false) || item.readyToSubmit;
        const submitNow = formComplete && mayAutoSubmit;
        if (submitNow && hasSubmit) {
          await report(item.jobKey, 'Review-sida klar — försöker submit', 'Inga fält att fylla i, hittade submit-knapp');
          if (await stopIfRuntimePaused('FINAL_SUBMIT')) return;
          await browserLease.renewNow();
          const commit = await executeSubmissionCommit({
            broker: actionBroker,
            item,
            page,
            provider,
            stageReport,
            workerId: WORKER_ID,
            assertAuthority: async () => {
              if (runtimeGate().blocked) throw new Error('RUNTIME_PAUSED_BEFORE_FINAL_DISPATCH');
              await browserLease.renewNow();
              browserLease.assertActive();
            },
          });
          if (commit.status === 'NEEDS_INBOX_VERIFICATION') {
            try {
              const res = await api<{ success: boolean; waitpointId?: string; error?: string }>('/api/worker/submit-needs-inbox-verification', {
                method: 'POST',
                body: JSON.stringify({
                  jobKey: item.jobKey,
                  intentId: commit.intentId,
                  grantToken: commit.grantToken,
                  taskId: item.applyTaskId,
                  reason: 'email_verification_needed',
                  externalRef: commit.externalRef,
                }),
              });
              if (!res.success) throw new Error(res.error ?? 'submit-needs-inbox-verification failed');
              await report(item.jobKey, 'Pausad för e-postverifiering', res.waitpointId ?? '');
            } catch (error) {
              const msg = error instanceof Error ? error.message : String(error);
              await report(item.jobKey, 'E-postverifieringsövergång misslyckades', msg);
              await api('/api/worker/unverified-submission', {
                method: 'POST',
                body: JSON.stringify({
                  jobKey: item.jobKey,
                  intentId: commit.intentId,
                  grantToken: commit.grantToken,
                  externalRef: commit.externalRef,
                  reason: 'email_verification_transition_failed',
                  evidence: commit.evidence,
                }),
              }).catch(() => {});
              await reportTask(item, 'SUBMIT_UNVERIFIED', 'EMAIL_VERIFICATION_TRANSITION_FAILED', {
                provider,
                stageReport,
                lastError: msg,
              });
            }
            return;
          }
          if (commit.status === 'DENIED') {
            const needsConsent = /no_commit|consent|auto_disabled|policy/i.test(commit.reason);
            await reportTask(item, needsConsent ? 'BLOCKED_HUMAN' : 'RETRY_SCHEDULED', 'SUBMIT_AUTHORIZATION_DENIED', {
              provider,
              stageReport,
              lastError: commit.reason,
            });
          }
          return;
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
        const clicked = await clickAction(page, INITIAL_APPLY_ACTIONS, actionBroker, 'OPEN_APPLICATION');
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
            await escalate({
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
            await escalate({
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
        await escalate({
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
        // Re-map on every lease, including a resumed confirmation flow.
        // Values already present in the page are untrusted portal state: they
        // may be defaults, stale values from another attempt, or prompt-
        // injected content. Only fresh host-grounded mappings may authorize a
        // candidate value before commit.
        const mapped = await api<{ answers: FieldAnswer[] }>(
          '/api/worker/map-fields',
          {
            method: 'POST',
            body: JSON.stringify({
              jobKey: item.jobKey,
              applyTaskId: item.applyTaskId,
              attemptCount: item.attemptCount,
              workerId: item.workerId,
              cancelEpoch: item.cancelEpoch,
              browserLeaseId: item.browserLeaseId,
              browserFenceToken: item.browserFenceToken,
              browserLeaseGeneration: item.browserLeaseGeneration,
              fields,
              page: { url: page.url(), provider, step },
            }),
            headers: { 'x-worker-id': WORKER_ID },
          },
        );
        answers = mapped.answers;
      } catch (error) {
        const reason = error instanceof Error ? error.message : 'field_mapping_failed';
        await report(item.jobKey, 'Formulärmappning misslyckades', reason);
        const missing = fields
          .filter((field) => field.required)
          .map((field) => ({
            label: field.label || field.name,
            name: field.name,
            reason: 'verified_truth_mapping_unavailable',
            required: true,
          }));
        if (missing.length > 0) {
          await requestProfileFields(item.jobKey, missing);
          await parkWaitpoint({
            item,
            kind: 'ANSWER_QUESTION',
            summary: 'Verifierad ansökningsdata kunde inte hämtas. Inga formulärvärden skrevs. Bekräfta de saknade uppgifterna för just detta task/attempt.',
            filled: allFilled,
            missing,
            provider,
            stageReport,
          });
          await reportTask(item, 'BLOCKED_HUMAN', 'VERIFIED_TRUTH_MAPPING_UNAVAILABLE', {
            provider,
            stageReport,
            lastError: reason,
          });
        } else {
          await reportTask(item, 'RETRY_SCHEDULED', 'FIELD_MAPPING_FAILED_BEFORE_DOM_WRITE', {
            provider,
            stageReport,
            lastError: reason,
          });
        }
        return;
      }

      // Merge only host-local values (verified queue profile, one-use transient
      // answer, local identity or CredentialRef), then stop before the first DOM
      // write if any required fact is absent.
      answers = mergeGroundedAnswers(answers, localBestEffortAnswers(item, fields));
      const missingBeforeDom = missingRequiredBeforeDom(fields, answers);
      const termsMissingBeforeDom = missingBeforeDom.filter((missing) =>
        /terms.*grant|required.*terms|villkor|privacy|gdpr|samtycke|consent/i.test(`${missing.reason} ${missing.label}`),
      );
      const truthMissingBeforeDom = missingBeforeDom.filter((missing) => !termsMissingBeforeDom.includes(missing));
      if (truthMissingBeforeDom.length > 0) {
        const reason = `${truthMissingBeforeDom.length} required verified value(s) missing before DOM write`;
        await report(item.jobKey, 'Behöver verifierad information', reason);
        await requestProfileFields(item.jobKey, truthMissingBeforeDom);
        await parkWaitpoint({
          item,
          kind: 'ANSWER_QUESTION',
          summary: 'Workern saknar verifierad information och har därför inte skrivit något i formuläret. Svara en gång så binds svaret till detta task/attempt.',
          filled: allFilled,
          missing: truthMissingBeforeDom,
          provider,
          stageReport,
        });
        await reportTask(item, 'BLOCKED_HUMAN', 'MISSING_VERIFIED_FACT_BEFORE_DOM_WRITE', {
          provider,
          stageReport,
          lastError: reason,
        });
        return;
      }
      if (termsMissingBeforeDom.length > 0) {
        const accepted = await acceptRequiredPortalTerms({
          page,
          item,
          broker: actionBroker,
          requiredLabels: termsMissingBeforeDom.map((missing) => missing.label),
        });
        if (accepted < termsMissingBeforeDom.length) {
          await parkWaitpoint({
            item,
            kind: 'ANSWER_QUESTION',
            summary: 'Obligatoriska portalvillkor kräver ett separat versionsbundet opt-in och ett färskt TERMS_ACCEPT-grant. Inga kandidatvärden skrevs.',
            filled: allFilled,
            missing: termsMissingBeforeDom,
            provider,
            stageReport,
          });
          await reportTask(item, 'BLOCKED_HUMAN', 'TERMS_ACCEPT_GRANT_REQUIRED', {
            provider,
            stageReport,
            lastError: 'required portal terms could not be grant-authorized',
          });
          return;
        }
      }

      const fillResult = await fill(page, handles, fields, answers, actionBroker);
      await recordFilledFieldAudits(item, fillResult.filled);
      let sweepCount = await autonomousDomSweep(page, item);
      if (sweepCount) await report(item.jobKey, 'Autonom efterfyllning', `${sweepCount} standardfält/samtycken/dropdowns`);
      const termsAccepted = await acceptRequiredPortalTerms({ page, item, broker: actionBroker });
      if (termsAccepted) {
        sweepCount += termsAccepted;
        await report(item.jobKey, 'Obligatoriska portalvillkor godkända', `${termsAccepted} versionsbundna TERMS_ACCEPT-grant användes`);
      }
      allFilled.push(...fillResult.filled.map((f) => ({ ...f, label: `Steg ${step}: ${f.label}` })));
      let domMissing = await requiredStillMissing(page);
      await report(
        item.jobKey,
        `Fyllde ${fillResult.filled.length} av ${fields.length} fält`,
        domMissing.length ? `${domMissing.length} saknas efter kontroll` : summarizeFilled(fillResult.filled),
      );

      if (fields.length > 0 && fillResult.filled.length === 0) {
        const localAnswers = localBestEffortAnswers(item, fields);
        const localFill = await fill(page, handles, fields, localAnswers, actionBroker);
        if (localFill.filled.length) {
          await recordFilledFieldAudits(item, localFill.filled);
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
          purpose: fillResult.filled.length === 0 ? 'prepare_form' : 'fill_missing',
          provider,
          detail: fillResult.filled.length === 0
            ? 'deterministic fill produced 0 filled fields'
            : `${domMissing.length} required field(s) still empty after deterministic fill`,
          broker: actionBroker,
          missing: domMissing,
          answers,
        });
        if (assisted.attempted) {
          if (assisted.progressed) {
            if (assisted.filled?.length) {
              fillResult.filled.push(...assisted.filled);
              allFilled.push(...assisted.filled.map((f) => ({ ...f, label: `Steg ${step} Stagehand: ${f.label}` })));
              await recordFilledFieldAudits(item, assisted.filled);
              await report(item.jobKey, 'Stagehand fyllde fält via host-broker', `${assisted.filled.length} fält`);
            }
            const afterAssistSweep = await autonomousDomSweep(page, item);
            if (afterAssistSweep) await report(item.jobKey, 'Autonom efterfyllning efter Stagehand', `${afterAssistSweep} standardfält/samtycken/dropdowns`);
            domMissing = await requiredStillMissing(page);
            if (domMissing.length === 0) continue;
          }

          await page.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {});
          await page.waitForTimeout(1500);
          const refreshed = await extractFields(page);
          fields = refreshed.fields;
          handles = refreshed.handles;
          fileHandles = refreshed.fileHandles;
          const retryMapped = await api<{ answers: FieldAnswer[] }>(
            '/api/worker/map-fields',
            {
              method: 'POST',
              body: JSON.stringify({
                jobKey: item.jobKey,
                applyTaskId: item.applyTaskId,
                attemptCount: item.attemptCount,
                workerId: item.workerId,
                cancelEpoch: item.cancelEpoch,
                browserLeaseId: item.browserLeaseId,
                browserFenceToken: item.browserFenceToken,
                browserLeaseGeneration: item.browserLeaseGeneration,
                fields,
                page: { url: page.url(), provider, step, retry: true },
              }),
              headers: { 'x-worker-id': WORKER_ID },
            },
          ).catch(() => null);
          if (retryMapped?.answers?.length) {
            const retryFill = await fill(page, handles, fields, retryMapped.answers, actionBroker);
            if (retryFill.filled.length) {
              await recordFilledFieldAudits(item, retryFill.filled);
              fillResult.filled.push(...retryFill.filled);
              allFilled.push(...retryFill.filled.map((f) => ({ ...f, label: `Steg ${step} retry: ${f.label}` })));
              await report(item.jobKey, 'Fyllde efter agentåterhämtning', `${retryFill.filled.length} av ${fields.length} fält`);
            }
          }
          sweepCount = await autonomousDomSweep(page, item);
          if (sweepCount) await report(item.jobKey, 'Autonom efterfyllning efter agent', `${sweepCount} standardfält/samtycken/dropdowns`);
          domMissing = await requiredStillMissing(page);
        }
      }

      let cvUploaded = 0;
      if (fileHandles.length > 0 || (fields.length > 0 && page)) {
        if (await stopIfRuntimePaused('CV_UPLOAD')) return;
        cvUploaded = await uploadCv(item, fileHandles, page, actionBroker).catch(() => 0);
        if (cvUploaded) {
          allFilled.push({ label: `Steg ${step}: CV`, value: 'uppladdat' });
          await report(item.jobKey, 'Laddade upp CV', `${cvUploaded} fil(er)`);
          const cvReady = await stabilizeAfterCvUpload(page, actionBroker);
          // CV parsing can re-render the form and wipe programmatic radio/consent state.
          await reconcileRadiosAndConsent(page, fillResult.filled);
          cvReady.nextReady = Boolean(await findAction(page, [...NEXT_ACTIONS, ...SUBMIT_ACTIONS]));
          await report(
            item.jobKey,
            cvReady.nextReady ? 'CV-steg klart — nästa är aktiv' : 'CV uppladdat men nästa blev inte aktiv',
            `${cvReady.radioChecked} radio/samtycke valt`,
          );
        }
        if (fileHandles.length > 0 && cvUploaded === 0) {
          allMissing.push({ label: 'CV', reason: 'cv_upload_failed_or_missing', required: true });
        }
      }

      if (stagehand && !requiresHumanTruth(domMissing)) {
        const assisted = await stagehandAssist({
          stagehand,
          page,
          item,
          purpose: 'prepare_form',
          provider,
          detail: `${fields.length} fields before submit/next`,
          broker: actionBroker,
          missing: domMissing,
          answers,
        });
        if (assisted.attempted) {
          if (assisted.progressed && assisted.filled?.length) {
            fillResult.filled.push(...assisted.filled);
            allFilled.push(...assisted.filled.map((f) => ({ ...f, label: `Steg ${step} Stagehand: ${f.label}` })));
            await recordFilledFieldAudits(item, assisted.filled);
            await report(item.jobKey, 'Stagehand fyllde fält före submit', `${assisted.filled.length} fält`);
          }
          const afterAssistSweep = await autonomousDomSweep(page, item);
          if (afterAssistSweep) await report(item.jobKey, 'Autonom efterfyllning efter Playground', `${afterAssistSweep} standardfält/samtycken/dropdowns`);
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
        await escalate({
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
            broker: actionBroker,
            missing: domMissing,
            answers,
          });
          if (assisted.progressed) {
            if (assisted.filled?.length) {
              fillResult.filled.push(...assisted.filled);
              allFilled.push(...assisted.filled.map((f) => ({ ...f, label: `Steg ${step} Stagehand: ${f.label}` })));
              await recordFilledFieldAudits(item, assisted.filled);
              await report(item.jobKey, 'Stagehand fyllde saknade fält', `${assisted.filled.length} fält`);
            }
            const stillMissing = await requiredStillMissing(page);
            if (stillMissing.length === 0) {
              await report(item.jobKey, 'Playground-assist fyllde saknade fält', 'Fortsätter ansökningsflödet.');
              continue;
            }
          }
          await escalate({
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
        await escalate({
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
        const nextEl = await findAction(page, NEXT_ACTIONS);
        const nextLabel = nextEl ? await nextEl.evaluate((el) => (el as HTMLElement).innerText?.trim()).catch(() => '?') : null;
        await report(item.jobKey, `findAction next`, `found=${Boolean(nextEl)}, label=${nextLabel ?? 'null'}`);
        const clicked = await clickAction(page, NEXT_ACTIONS, actionBroker, 'NEXT_STEP');
        await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
        await page.waitForTimeout(1200);
        await report(item.jobKey, `clickAction result`, `clicked=${clicked}, url=${page.url()}`);
        continue;
      }

      const hasSubmit = await hasSubmitCandidate(page);
      const formComplete = allMissing.length === 0 && !classification.blockers.length;
      const mayAutoSubmit = canSubmit(item.autonomyPolicy, item.autoSubmit ?? false) || item.readyToSubmit;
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
          if (await stopIfRuntimePaused('CV_UPLOAD')) return;
          const reattached = await uploadCv(item, [], page, actionBroker).catch(() => 0);
          if (reattached > 0) {
            await report(item.jobKey, 'CV återbifogat före submit', 'Obligatoriskt filfält var tomt — löst innan ansökan skickas.');
          } else {
            allMissing.push({ label: 'CV (obligatorisk fil)', reason: 'required_file_not_attached', required: true });
            await report(item.jobKey, 'Obligatoriskt CV-fält kunde inte bevisas bifogat', 'Skickar inte halvfärdig ansökan — eskalerar istället.');
            await escalate({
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
        if (await stopIfRuntimePaused('FINAL_SUBMIT')) return;
        await browserLease.renewNow();
        const commit = await executeSubmissionCommit({
          broker: actionBroker,
          item,
          page,
          provider,
          stageReport,
          workerId: WORKER_ID,
          assertAuthority: async () => {
            if (runtimeGate().blocked) throw new Error('RUNTIME_PAUSED_BEFORE_FINAL_DISPATCH');
            await browserLease.renewNow();
            browserLease.assertActive();
          },
        });
        if (commit.status === 'NEEDS_INBOX_VERIFICATION') {
          try {
            const res = await api<{ success: boolean; waitpointId?: string; error?: string }>('/api/worker/submit-needs-inbox-verification', {
              method: 'POST',
              body: JSON.stringify({
                jobKey: item.jobKey,
                intentId: commit.intentId,
                grantToken: commit.grantToken,
                taskId: item.applyTaskId,
                reason: 'email_verification_needed',
                externalRef: commit.externalRef,
              }),
            });
            if (!res.success) throw new Error(res.error ?? 'submit-needs-inbox-verification failed');
            await report(item.jobKey, 'Pausad för e-postverifiering', res.waitpointId ?? '');
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            await report(item.jobKey, 'E-postverifieringsövergång misslyckades', msg);
            await api('/api/worker/unverified-submission', {
              method: 'POST',
              body: JSON.stringify({
                jobKey: item.jobKey,
                intentId: commit.intentId,
                grantToken: commit.grantToken,
                externalRef: commit.externalRef,
                reason: 'email_verification_transition_failed',
                evidence: commit.evidence,
              }),
            }).catch(() => {});
            await reportTask(item, 'SUBMIT_UNVERIFIED', 'EMAIL_VERIFICATION_TRANSITION_FAILED', {
              provider,
              stageReport,
              lastError: msg,
            });
          }
          return;
        }
        if (commit.status === 'DENIED') {
          const needsConsent = /no_commit|consent|auto_disabled|policy/i.test(commit.reason);
          await reportTask(item, needsConsent ? 'BLOCKED_HUMAN' : 'RETRY_SCHEDULED', 'SUBMIT_AUTHORIZATION_DENIED', {
            provider,
            stageReport,
            lastError: commit.reason,
          });
        }
        // A consumed grant or attempted click is terminal for this attempt. The
        // executor never hands an uncertain outcome to Stagehand or Skyvern.
        return;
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
        await escalate({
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
        broker: actionBroker,
        missing: domMissing,
        answers,
      });
      if (assistedAdvance.progressed) {
        if (assistedAdvance.filled?.length) {
          fillResult.filled.push(...assistedAdvance.filled);
          allFilled.push(...assistedAdvance.filled.map((f) => ({ ...f, label: `Steg ${step} Stagehand: ${f.label}` })));
          await recordFilledFieldAudits(item, assistedAdvance.filled);
          await report(item.jobKey, 'Stagehand avancerade', `${assistedAdvance.filled.length} fält`);
        }
        continue;
      }
      await escalate({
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
    await escalate({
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
    if (browserLease.isLost()) {
      log.error({ message: 'browser lease lost; engine stopped fail-closed', jobKey: item.jobKey, error: msg });
      await deadLetter(item.jobKey, 'browser_lease_lost', msg, {
        applyUrl: item.applyUrl,
        leaseId: browserLease.leaseId,
        generation: browserLease.generation,
        externalState: 'UNKNOWN',
      });
      await reportTask(item, 'UNKNOWN_EXTERNAL_STATE', 'UNKNOWN_EXTERNAL_STATE_BROWSER_LEASE_LOST', {
        provider: providerForUrl(item.applyUrl),
        lastError: 'Browser lease renewal failed; all engines were stopped and automatic retry is disabled.',
      });
      await report(item.jobKey, 'Browser-leasen förlorades', 'Alla motorer stoppades. Jobbet är parkerat för att förhindra stale-worker-åtgärder.');
      return;
    }
    log.error({ message: 'process job error', jobKey: item.jobKey, error: msg });
    await deadLetter(item.jobKey, 'unexpected', msg, await capture(page, { applyUrl: item.applyUrl }));
    await reportFailed(item.jobKey, msg);
    await reportTask(item, 'RETRY_SCHEDULED', 'UNEXPECTED_ERROR', {
      provider: providerForUrl(item.applyUrl),
      lastError: msg,
    });
  } finally {
    browserLease.signal.removeEventListener('abort', stopEngineOnLeaseLoss);
    if (stagehand) await stagehand.close({ force: true }).catch(() => {});
    await page.close().catch(() => {});
    if (perJob) await perJob.close().catch(() => {});
    cleanupCvTempFiles();
    await flushReports().catch(() => {});
  }
}

export async function processJob(shared: BrowserContext | null, item: QueueItem): Promise<void> {
  inFlight++;
  let browserLease: BrowserLeaseHandle | null = null;
  try {
    item.workerId = WORKER_ID;
    if (!hasDurableQueueBinding(item)) {
      log.error({
        message: 'refusing browser work without a durable task/attempt/fence snapshot',
        jobKey: item.jobKey,
      });
      await deadLetter(item.jobKey, 'invalid_durable_queue_binding', 'Browser work requires a durable ApplyTask binding', {
        hasTaskId: Boolean(item.applyTaskId),
        hasRunId: Boolean(item.applyRunId),
        attempt: item.attemptCount ?? null,
        cancelEpoch: item.cancelEpoch ?? null,
      }).catch(() => {});
      return;
    }
    browserLease = await acquireBrowserLease(item);
    // Motor handoff: Stagehand is the primary engine. Request its capability
    // exactly before the browser session is created. Skyvern is requested later,
    // only after Playwright/Stagehand has stopped and the lease engine has been
    // revalidated to SKYVERN.
    item.stagehandMotorCapability = await requestEngineCapability(item, 'stagehand');
    return await processJobImpl(shared, item, browserLease);
  } catch (error) {
    if (/BROWSER_PROFILE_BUSY/i.test(error instanceof Error ? error.message : String(error))) {
      await reportTask(item, 'RETRY_SCHEDULED', 'BROWSER_PROFILE_BUSY', {
        provider: providerForUrl(item.applyUrl),
        lastError: 'En annan browseruppgift använder profilens session.',
      });
      return;
    }
    throw error;
  } finally {
    await browserLease?.release();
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
  const gate = runtimeGate();
  if (gate.blocked) {
    idleLog(`[runtime] ${gate.mode.toLowerCase()} — inga nya uppgifter eller externa sidoeffekter startas.`);
    const draining = gate.mode === 'DRAINING';
    await heartbeat({
      status: draining ? 'HEALTHY' : 'DEGRADED',
      success: draining,
      error: draining ? null : `RUNTIME_${gate.mode}`,
      details: {
        inFlight,
        runtimeGate: gate.mode,
        browserExecutableReady: browserExecutableReady(),
        stagehandEnabled: stagehandRuntimeEnabled(),
        stagehandOwned: false,
        skyvernEnabled: skyvernRuntimeEnabled(),
      },
    }).catch(() => {});
    await reportMetricsIfDue();
    return shared;
  }
  let missionActive = false;
  try {
    try {
      const autopilot = await api<{ runs: number }>('/api/worker/autopilot/tick', {
        method: 'POST',
        headers: { 'x-worker-id': WORKER_ID },
        body: '{}',
        timeoutMs: 120_000,
      });
      missionActive = autopilot.runs > 0;
      setMissionAwake(missionActive);
    } catch (error) {
      log.warn({ message: 'durable autopilot tick failed; browser queue continues', error });
    }
    await maintenanceSweepIfDue();
    void sweepGmailConfirmationsIfDue();
    void sendDigestIfDue();
    void triggerAgentIfDue();
    let queue: QueueItem[] = [];
    try {
      const claimed = await api<{ queue: QueueItem[] }>(`/api/worker/apply-tasks/claim?limit=${WORKER_CONCURRENCY}`, {
        headers: { 'x-worker-id': WORKER_ID },
      });
      queue = claimed.queue;
    } catch (e) {
      // Browser execution without a durable ApplyTask has no task/attempt,
      // cancel epoch or fencing snapshot. Never fall back to the legacy queue.
      log.error({ message: 'durable task claim failed; browser work remains fail-closed', error: e });
      queue = [];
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
    missionActive = true;
    setMissionAwake(true);
    log.info(`Plockade ${queue.length} jobb. Samtidighet: ${WORKER_CONCURRENCY}.`);
    for (let i = 0; i < queue.length; i += WORKER_CONCURRENCY) {
      const batch = queue.slice(i, i + WORKER_CONCURRENCY);
      const results = await Promise.allSettled(
        batch.map(async (item) => {
          const currentGate = runtimeGate();
          if (currentGate.blocked) {
            await reportTask(item, 'RETRY_SCHEDULED', `RUNTIME_${currentGate.mode}`, {
              reason: `Runtime gate changed to ${currentGate.mode} after claim`,
            });
            return;
          }
          try {
            if (!item.userId) throw new Error('BUDGET_TENANT_REQUIRED');
            const budget = await checkBudget(item.applyRunId ?? 'worker', item.userId);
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
            log.error({ message: 'Budget check unavailable; expensive task deferred', jobKey: item.jobKey, error: e });
            await reportTask(item, 'RETRY_SCHEDULED', 'BUDGET_CHECK_UNAVAILABLE', {
              reason: e instanceof Error ? e.message : String(e),
            });
            return;
          }
          return processJob(shared?.context ?? null, item);
        }),
      );
      results.forEach((result, idx) => {
        if (result.status === 'rejected') {
          log.error({ message: 'processJob rejected', jobKey: batch[idx]?.jobKey, error: result.reason });
        }
      });
    }
    return shared;
  } catch (err) {
    log.error({ message: 'tick error', error: err });
    return shared;
  } finally {
    setMissionAwake(missionActive || inFlight > 0);
    await reportMetricsIfDue();
    void heartbeat({
      status: 'HEALTHY',
      success: true,
      details: {
        inFlight,
        concurrency: WORKER_CONCURRENCY,
        stagehandEnabled: stagehandRuntimeEnabled(),
        stagehandOwned: false,
        stagehandOwnedFirst: false,
        skyvernEnabled: skyvernRuntimeEnabled(),
        browserExecutableReady: browserExecutableReady(),
      },
    }).catch(() => {});
  }
}

// ── Login mode ─────────────────────────────────────────────────────────────

async function runLogin(): Promise<void> {
  log.info('Login mode — Nexus opens the tenant-isolated persistent browser. Close it when sign-in is complete.');
  const profileKey = process.env.NEXUS_LOCAL_USER_EMAIL || 'local-user';
  const { context } = await acquire(false, undefined, 'local', profileKey);
  for (const url of LOGIN_URLS) {
    const page = await context.newPage();
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
  }
  await new Promise<void>((resolve) => context.on('close', () => resolve()));
  log.info('Login session saved.');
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
    await stopHeartbeat();
    stopMissionAwake();
    return inFlight > 0 ? 1 : 0;
  })();
  return shutdownPromise;
}

// ── Main ───────────────────────────────────────────────────────────────────

async function main() {
  process.on('unhandledRejection', (e) => log.error({ message: 'unhandledRejection', error: e }));
  process.on('uncaughtException', (e) => log.error({ message: 'uncaughtException', error: e }));
  // Reconcile the exact locally-managed wrapper before accepting queue work.
  // Failure is fatal: continuing could let an orphan and this worker control
  // the same external run concurrently.
  await reconcileLocalSkyvernOrphans();
  startHeartbeat();

  if (LOGIN_MODE) {
    process.on('SIGTERM', () => { log.info('[login] SIGTERM ignored'); });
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
  log.info(
    `Nexus apply worker started. App: ${APP_URL}. Poll: ${POLL_INTERVAL_MS}ms. ` +
    `Metrics: ${METRICS_INTERVAL_MS}ms. ` +
    `Browser: Stagehand-owned local Chromium + Playwright (${USER_DATA_DIR}); Skyvern is exclusive fallback.`,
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
