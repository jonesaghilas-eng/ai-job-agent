/**
 * Skyvern module: cloud/local Skyvern vision-agent fallback for job applications,
 * including Docker lifecycle, CV upload, prompt construction, and run polling.
 *
 * Extracted from ../index.ts — imports shared utilities from there.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { QueueItem, StageReport } from './types.js';
import { api } from './api-client.js';
import { report, reportTask, deadLetter } from './reporter.js';
import { sleep } from './browser-session.js';
import { normalizeApplyUrl, providerForUrl } from './url-utils.js';
import { logger } from './logger.js';
import { markSubmittedByWorker } from './submit-auth.js';
import { stagehandVariables } from './stagehand.js';
import { loadWorkerState, saveWorkerState, registerHydration } from './worker-state.js';

// ── Constants ──────────────────────────────────────────────────────────────────
const log = logger('skyvern');

const SKYVERN_API_KEY = process.env.SKYVERN_API_KEY ?? '';
// Cloud lives at https://api.skyvern.com and serves `/v1/...`. A SELF-HOSTED
// Skyvern (see ../skyvern-local) ALSO serves the modern run API at the root
// (`/v1/run/tasks`, `/v1/runs/{id}` — verified via its openapi.json; only some
// legacy routes sit under `/api`). So point SKYVERN_BASE_URL at
// `http://<host>:8000` with NO suffix — the paths below resolve for both.
const SKYVERN_BASE_URL = (process.env.SKYVERN_BASE_URL ?? 'https://api.skyvern.com').replace(/\/$/, '');
// Skyvern is currently opt-in only. Swedish job flows rarely need a CAPTCHA
// cloud agent, and a disabled Skyvern layer was adding noisy "fallback missing"
// events. Set SKYVERN_ENABLED=true + SKYVERN_API_KEY to re-enable later.
export const SKYVERN_ENABLED = process.env.SKYVERN_ENABLED === 'true' && Boolean(SKYVERN_API_KEY);
const SKYVERN_ENGINE = process.env.SKYVERN_ENGINE ?? 'skyvern-2.0';
const SKYVERN_MAX_STEPS = Number(process.env.SKYVERN_MAX_STEPS ?? '25');
// Trial-tier Skyvern runs queue + reason slowly; 8 min gave up mid-run and the
// chain fell through to Playwright on the SAME form (duplicate hazard). Wait
// longer, and on timeout CANCEL the cloud run before anything else may touch the job.
const SKYVERN_TIMEOUT_MS = Number(process.env.SKYVERN_TIMEOUT_MS ?? String(20 * 60 * 1000));
const SKYVERN_POLL_MS = Number(process.env.SKYVERN_POLL_MS ?? '10000');
const SKYVERN_PROXY_LOCATION = process.env.SKYVERN_PROXY_LOCATION ?? 'RESIDENTIAL';
const SKYVERN_LOCAL_MANAGED = process.env.SKYVERN_LOCAL_MANAGED === 'true';
const SKYVERN_LOCAL_IDLE_MS = Number(process.env.SKYVERN_LOCAL_IDLE_MS ?? String(5 * 60 * 1000));
const SKYVERN_COMPOSE_FILE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../skyvern-local/docker-compose.yml');
const DOCKER_BIN = fs.existsSync('/Applications/Docker.app/Contents/Resources/bin/docker')
  ? '/Applications/Docker.app/Contents/Resources/bin/docker'
  : 'docker';
let skyvernIdleTimer: ReturnType<typeof setTimeout> | null = null;

// ── Types ──────────────────────────────────────────────────────────────────────
type SkyvernRunStatus = 'created' | 'queued' | 'running' | 'timed_out' | 'failed' | 'terminated' | 'completed' | 'canceled';
type SkyvernRunResponse = {
  run_id?: string;
  status?: SkyvernRunStatus;
  output?: Record<string, unknown> | null;
  failure_reason?: string | null;
  app_url?: string | null;
  recording_url?: string | null;
  screenshot_urls?: string[] | null;
  browser_session_id?: string | null;
  browser_profile_id?: string | null;
  step_count?: number | null;
  errors?: unknown[] | null;
};
type SkyvernFallbackResult = {
  attempted: boolean;
  submitted: boolean;
  clickedSubmit?: boolean;
  reason?: string;
  runId?: string;
  appUrl?: string | null;
};

// ── Skyvern HTTP helper ────────────────────────────────────────────────────────

export async function skyvernFetch<T>(pathPart: string, init?: RequestInit): Promise<T> {
  // Reads (status polls, cancel) retry through transient 5xx/network hiccups — a
  // single 504 must not orphan a live cloud run. Run-CREATION (POST /run/tasks) is
  // never auto-retried: a duplicate create means a duplicate application.
  const isCreate = /\/run\//.test(pathPart) && (init?.method ?? 'GET').toUpperCase() === 'POST' && !/\/cancel$/.test(pathPart);
  const maxAttempts = isCreate ? 1 : 3;
  let lastError: Error = new Error('skyvern_fetch_failed');
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const res = await fetch(`${SKYVERN_BASE_URL}${pathPart}`, {
        ...init,
        signal: init?.signal ?? AbortSignal.timeout(90_000),
        headers: {
          ...(init?.body instanceof FormData ? {} : { 'Content-Type': 'application/json' }),
          'x-api-key': SKYVERN_API_KEY,
          ...(init?.headers ?? {}),
        },
      });
      const json = (await res.json().catch(() => ({}))) as T & { detail?: string; message?: string; error?: string };
      if (!res.ok) {
        const err = new Error(json.error || json.message || json.detail || `Skyvern ${pathPart} failed (${res.status})`);
        if (res.status >= 500 && attempt < maxAttempts) {
          lastError = err;
          await sleep(2000 * attempt);
          continue;
        }
        throw err;
      }
      return json;
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
      if (attempt >= maxAttempts || /failed \(4\d\d\)/.test(lastError.message) || lastError.name === 'AbortError') throw lastError;
      await sleep(2000 * attempt);
    }
  }
  throw lastError;
}

// ── Docker Compose helpers ─────────────────────────────────────────────────────

function runDockerCompose(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(DOCKER_BIN, ['compose', '-f', SKYVERN_COMPOSE_FILE, ...args], {
      stdio: 'ignore',
    });
    child.once('error', reject);
    child.once('exit', (code) => code === 0 ? resolve() : reject(new Error(`docker compose exited ${code}`)));
  });
}

export async function ensureLocalSkyvern(): Promise<void> {
  if (!SKYVERN_LOCAL_MANAGED) return;
  if (skyvernIdleTimer) {
    clearTimeout(skyvernIdleTimer);
    skyvernIdleTimer = null;
  }
  const heartbeat = `${SKYVERN_BASE_URL}/api/v1/heartbeat`;
  const heartbeatInit = { signal: AbortSignal.timeout(2500), headers: { 'x-api-key': SKYVERN_API_KEY } } as RequestInit;
  if ((await fetch(heartbeat, heartbeatInit).catch(() => null))?.ok) return;
  log.info(`[resources] Startar lokal Skyvern-vision vid behov.`);
  await runDockerCompose(['up', '-d', 'postgres', 'skyvern']);
  const deadline = Date.now() + 3 * 60 * 1000;
  while (Date.now() < deadline) {
    const response = await fetch(heartbeat, { signal: AbortSignal.timeout(3000), headers: { 'x-api-key': SKYVERN_API_KEY } }).catch(() => null);
    if (response?.ok) return;
    await sleep(3000);
  }
  throw new Error('Local Skyvern did not become healthy within 180 seconds');
}

export function scheduleLocalSkyvernShutdown(): void {
  if (!SKYVERN_LOCAL_MANAGED) return;
  if (skyvernIdleTimer) clearTimeout(skyvernIdleTimer);
  skyvernIdleTimer = setTimeout(() => {
    skyvernIdleTimer = null;
    void runDockerCompose(['stop', 'skyvern-ui', 'skyvern', 'postgres'])
      .then(() => log.info(`[resources] Lokal Skyvern stoppad efter inaktivitet.`))
      .catch((error) => log.error({ message: '[resources] Kunde inte stoppa Skyvern', error }));
  }, Math.max(60_000, SKYVERN_LOCAL_IDLE_MS));
}

// ── CV upload (canonical in cv-handler.ts) ─────────────────────────────────────

import { signedCvUrl, uploadCvToSkyvern } from './cv-handler.js';

// ── Prompt construction ────────────────────────────────────────────────────────

export function skyvernPrompt(args: {
  item: QueueItem;
  provider: string;
  reason: string;
  cv?: { s3Uri?: string; presignedUrl?: string; filename?: string } | null;
}): string {
  const vars = Object.entries(stagehandVariables(args.item))
    .map(([key, val]) => `${key}: ${String(val.value ?? '')}`)
    .filter((line) => !/password:\s*$/i.test(line))
    .join('\n');
  const passwordHint = args.item.applyAccount?.password
    ? 'A candidate account password is provided in the variables as password. Use it only for portal login/signup fields.'
    : 'No candidate account password is available; do not create an account if a password is required.';
  const cvHint = args.cv?.presignedUrl || args.cv?.s3Uri
    ? `If the application asks for a CV/resume upload, use this uploaded CV file (${args.cv.filename ?? 'CV'}): ${args.cv.presignedUrl ?? args.cv.s3Uri}`
    : 'No CV file reference is available in this fallback. If a CV upload is strictly required and not already present, stop and report cv_required.';
  return [
    `You are completing a real job application for "${args.item.title}" at "${args.item.company}".`,
    `Starting URL: ${normalizeApplyUrl(args.item.applyUrl)}`,
    `Provider guess: ${args.provider}. Fallback reason from host worker: ${args.reason}.`,
    '',
    'Goal:',
    'Complete the application end-to-end as autonomously as possible: find the real application form, fill all required fields, create/login to candidate accounts when possible, upload the CV when required and available, accept required privacy/terms consent, continue through all steps, and click the final submit/send application button when complete.',
    '',
    'Candidate variables and reusable profile facts:',
    vars || '(none)',
    passwordHint,
    cvHint,
    '',
    'Important rules:',
    '- Use only provided candidate facts for identity/profile fields. Do not invent national ID/personnummer, degrees, licenses, references, work history, BankID, 2FA, email codes, or legal facts.',
    '- It is OK to use conservative standard answers for non-factual workflow fields: availability "omgående/enligt överenskommelse", salary "enligt överenskommelse", source "Arbetsförmedlingen/Platsbanken", required consent yes.',
    '- If CAPTCHA appears, use Skyvern built-in handling if available. If it cannot be solved, stop and report captcha_blocked.',
    '- If BankID, 2FA, SMS/email code, or unavailable truthful information is required, stop and report the blocker.',
    '- Do not stop just because one button/path fails. Try visible alternatives such as Ansök, Skicka ansökan, Apply, Start application, Continue, Next, Fortsätt.',
    '- After clicking final submit, wait for a thank-you/received/submitted confirmation page or text.',
    '',
    'Return structured output matching the schema. Set submitted=true only when a real portal/employer confirmation is visible. Set clicked_submit=true if you clicked a final submit but could not verify confirmation.',
  ].join('\n');
}

// ── Output parsing ─────────────────────────────────────────────────────────────

export function skyvernOutputSubmitted(output: Record<string, unknown> | null | undefined): boolean {
  if (!output) return false;
  const submitted = output.submitted;
  const confirmation = String(output.confirmation_text ?? output.confirmation ?? '').trim();
  return submitted === true && /(tack|thank|received|submitted|skickad|mottagen|registrerad|tagit emot|confirmation|bekräft)/i.test(confirmation);
}

export function skyvernOutputClickedSubmit(output: Record<string, unknown> | null | undefined): boolean {
  if (!output) return false;
  return output.clicked_submit === true || output.clickedSubmit === true;
}

// ── Credit guard & rate limiting ───────────────────────────────────────────────

// Credit guard: task retries re-enter the chain and were creating a fresh Skyvern
// cloud run per attempt (×5 per job). One run per job per window is enough — the
// outcome of the first run doesn't change because we ask again 20 minutes later.
const skyvernRunsByJob = new Map<string, number>();
const SKYVERN_MIN_RERUN_MS = Number(process.env.SKYVERN_MIN_RERUN_MS ?? String(6 * 60 * 60 * 1000));

export async function getSkyvernGlobalCooldownUntil(): Promise<number> {
  try {
    const value = await loadWorkerState<number>('skyvern:cooldown');
    return typeof value === 'number' ? value : 0;
  } catch {
    return 0;
  }
}

registerHydration('skyvern:runs', (value) => {
  skyvernRunsByJob.clear();
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (typeof v === 'number') skyvernRunsByJob.set(k, v);
    }
  }
});

// Daily free-tier quotas don't recover in minutes — a short cooldown just burns
// the whole queue against a wall that stands until the provider's daily reset.
export function llmCapacityCooldownMs(message: string): number {
  if (/per.?day|daily|free_tier_requests|insufficient balance|accessdenied\.unpurchased/i.test(message)) return 6 * 60 * 60 * 1000;
  return 15 * 60 * 1000;
}

export function isLlmCapacityError(message: string): boolean {
  return /429|402|503|quota|rate.?limit|resource_exhausted|service.?unavailable|high demand|insufficient balance|accessdenied\.unpurchased/i.test(message);
}

// ── Skyvern fallback run ───────────────────────────────────────────────────────

export async function runSkyvernFallback(args: {
  item: QueueItem;
  provider: string;
  stageReport: StageReport[];
  reason: string;
}): Promise<SkyvernFallbackResult> {
  if (!SKYVERN_ENABLED) {
    return { attempted: false, submitted: false, reason: 'skyvern_disabled' };
  }
  const cooldownUntil = await getSkyvernGlobalCooldownUntil();
  if (Date.now() < cooldownUntil) {
    return { attempted: false, submitted: false, reason: `skyvern_rate_limit_cooldown_until_${new Date(cooldownUntil).toISOString()}` };
  }
  // Both memory (fast) and the DB-backed timestamp (survives worker deploys).
  const persisted = args.item.skyvernLastRunAt ? Date.parse(args.item.skyvernLastRunAt) : 0;
  const lastRun = Math.max(skyvernRunsByJob.get(args.item.jobKey) ?? 0, Number.isFinite(persisted) ? persisted : 0);
  if (lastRun && Date.now() - lastRun < SKYVERN_MIN_RERUN_MS) {
    await report(args.item.jobKey, 'Skyvern hoppas över', `Kördes redan för ${Math.round((Date.now() - lastRun) / 60000)} min sedan — sparar krediter, ingen ny molnkörning för samma jobb.`);
    return { attempted: false, submitted: false, reason: 'skyvern_recent_run_skipped' };
  }
  skyvernRunsByJob.set(args.item.jobKey, Date.now());
  saveWorkerState('skyvern:runs', Object.fromEntries(skyvernRunsByJob)).catch(() => {});
  const provider = args.provider || providerForUrl(args.item.applyUrl);
  try {
    await ensureLocalSkyvern();
    await report(args.item.jobKey, 'Skyvern fallback startar', `${provider} · ${args.reason}`);
    let cv: { s3Uri?: string; presignedUrl?: string; filename?: string } | null = null;
    try {
      cv = await uploadCvToSkyvern(args.item.jobKey, args.item.userId);
      if (cv) await report(args.item.jobKey, 'Skyvern fick CV-fil', cv.filename ?? cv.presignedUrl ?? cv.s3Uri);
    } catch (error) {
      await report(args.item.jobKey, 'Skyvern CV-uppladdning hoppades över', error instanceof Error ? error.message : String(error));
    }
    const run = await skyvernFetch<SkyvernRunResponse>('/v1/run/tasks', {
      method: 'POST',
      body: JSON.stringify({
        prompt: skyvernPrompt({ item: args.item, provider, reason: args.reason, cv }),
        url: normalizeApplyUrl(args.item.applyUrl),
        engine: SKYVERN_ENGINE,
        title: `Nexus apply fallback: ${args.item.title} · ${args.item.company}`.slice(0, 180),
        // Cloud uses residential proxies; a self-hosted Skyvern usually has none,
        // so allow disabling by setting SKYVERN_PROXY_LOCATION empty (omit the key).
        ...(SKYVERN_PROXY_LOCATION ? { proxy_location: SKYVERN_PROXY_LOCATION } : {}),
        max_steps: SKYVERN_MAX_STEPS,
        run_with: 'agent',
        include_action_history_in_verification: true,
        max_screenshot_scrolls: 3,
        data_extraction_schema: {
          type: 'object',
          properties: {
            submitted: { type: 'boolean' },
            clicked_submit: { type: 'boolean' },
            confirmation_text: { type: 'string' },
            final_url: { type: 'string' },
            blocker: { type: 'string' },
            fields_filled: { type: 'array', items: { type: 'string' } },
            files_uploaded: { type: 'array', items: { type: 'string' } },
            account_created_or_logged_in: { type: 'boolean' },
            notes: { type: 'string' },
          },
          required: ['submitted', 'clicked_submit', 'confirmation_text', 'blocker'],
        },
        error_code_mapping: {
          captcha_blocked: 'CAPTCHA could not be solved by Skyvern',
          bankid_required: 'BankID is required',
          verification_code_required: 'SMS/email/2FA verification code is required',
          missing_truthful_info: 'The form requires truthful candidate information that was not provided',
          cv_required: 'A CV upload is required but no file was available',
        },
      }),
    });
    const runId = run.run_id;
    if (!runId) throw new Error('Skyvern did not return run_id');
    await report(args.item.jobKey, 'Skyvern run skapad', `${runId}${run.app_url ? ` · ${run.app_url}` : ''}`);
    let current = run;
    const terminal = new Set<SkyvernRunStatus>(['completed', 'failed', 'terminated', 'timed_out', 'canceled']);
    const deadline = Date.now() + SKYVERN_TIMEOUT_MS;
    // Resource frugality: a 20-min run at 5s polls was ~240 API calls + DB writes
    // per job. Report ONLY on status change, plus a 3-min heartbeat for the lease.
    let lastReported = '';
    let lastHeartbeat = Date.now();
    while (Date.now() < deadline && current.status && !terminal.has(current.status)) {
      await sleep(SKYVERN_POLL_MS);
      try {
        current = await skyvernFetch<SkyvernRunResponse>(`/v1/runs/${encodeURIComponent(runId)}`, { method: 'GET', signal: AbortSignal.timeout(15_000) });
      } catch (pollError) {
        // A failed poll is NOT a failed run — the cloud browser keeps working.
        // Keep the last known status and try again until the deadline.
        log.info({ message: `skyvern poll error (tolerated): ${pollError instanceof Error ? pollError.message : String(pollError)}`, jobKey: args.item.jobKey });
        continue;
      }
      const statusNow = String(current.status ?? 'unknown');
      if (statusNow !== lastReported || Date.now() - lastHeartbeat > 3 * 60 * 1000) {
        lastReported = statusNow;
        lastHeartbeat = Date.now();
        await reportTask(args.item, 'BROWSER_RUNNING', 'SKYVERN_RUNNING', {
          provider,
          stageReport: args.stageReport,
          lastError: `Skyvern ${statusNow}${current.app_url ? ` · ${current.app_url}` : ''}`,
        });
      }
    }
    if (!current.status || !terminal.has(current.status)) {
      // Duplicate-apply guard: the cloud run is still driving the same form. CANCEL
      // it and confirm before returning — otherwise the local chain and Skyvern's
      // browser would both submit this application.
      let cancelConfirmed = false;
      try {
        await skyvernFetch(`/v1/runs/${encodeURIComponent(runId)}/cancel`, { method: 'POST' });
        for (let i = 0; i < 6 && !cancelConfirmed; i++) {
          await sleep(2000);
          current = await skyvernFetch<SkyvernRunResponse>(`/v1/runs/${encodeURIComponent(runId)}`, { method: 'GET' });
          cancelConfirmed = Boolean(current.status && terminal.has(current.status));
        }
      } catch {
        cancelConfirmed = false;
      }
      // If the cancel landed on a run that actually finished submitting, honor it.
      if (current.status === 'completed' && skyvernOutputSubmitted(current.output)) {
        const ref = String(current.output?.final_url || current.app_url || runId);
        await markSubmittedByWorker(args.item, provider, args.stageReport, 'SUBMITTED_VERIFIED_SKYVERN', ref, 'Skickade ansökan (bekräftad via Skyvern)');
        return { attempted: true, submitted: true, runId, appUrl: current.app_url };
      }
      await deadLetter(args.item.jobKey, 'skyvern_timeout', `Skyvern did not finish within ${SKYVERN_TIMEOUT_MS}ms (cancel ${cancelConfirmed ? 'confirmed' : 'UNCONFIRMED'})`, {
        runId,
        appUrl: current.app_url,
        status: current.status,
      });
      if (!cancelConfirmed) {
        // Could not prove the cloud run stopped — park the task instead of letting
        // the caller fall through to a local re-apply on the same form.
        await reportTask(args.item, 'SUBMIT_UNVERIFIED', 'SKYVERN_TIMEOUT_CANCEL_UNCONFIRMED', {
          provider,
          stageReport: args.stageReport,
          lastError: `Skyvern run ${runId} still in flight; parked to avoid a duplicate application`,
        });
        await report(args.item.jobKey, 'Skyvern-run kunde inte bekräftas stoppad', 'Jobbet parkeras för att undvika dubbelansökan.');
        return { attempted: true, submitted: false, clickedSubmit: true, runId, appUrl: current.app_url, reason: 'skyvern_cancel_unconfirmed' };
      }
      return { attempted: true, submitted: false, runId, appUrl: current.app_url, reason: 'skyvern_timeout_canceled' };
    }
    const submitted = skyvernOutputSubmitted(current.output);
    const clickedSubmit = skyvernOutputClickedSubmit(current.output);
    const externalRef = String(current.output?.final_url || current.app_url || current.recording_url || runId);
    if (current.status === 'completed' && submitted) {
      await markSubmittedByWorker(
        args.item,
        provider,
        args.stageReport,
        'SUBMITTED_VERIFIED_SKYVERN',
        externalRef,
        'Skickade ansökan (bekräftad via Skyvern)',
      );
      return { attempted: true, submitted: true, clickedSubmit, runId, appUrl: current.app_url };
    }
    const reason =
      String(current.output?.blocker || current.failure_reason || current.errors?.[0] || `Skyvern ${current.status}`).slice(0, 400);
    await deadLetter(args.item.jobKey, 'skyvern_fallback_not_verified', reason, {
      runId,
      appUrl: current.app_url,
      recordingUrl: current.recording_url,
      screenshotUrls: current.screenshot_urls,
      status: current.status,
      output: current.output,
      failureReason: current.failure_reason,
      errors: current.errors,
      stepCount: current.step_count,
    });
    if (isLlmCapacityError(reason)) {
      const cooldownUntil = Date.now() + llmCapacityCooldownMs(reason);
      await saveWorkerState('skyvern:cooldown', cooldownUntil).catch(() => {});
      await report(args.item.jobKey, 'Skyvern pausad efter modellkvot', `Fallback-motorn pausar till ${new Date(cooldownUntil).toISOString()}.`);
    }
    if (clickedSubmit) {
      await api('/api/worker/unverified-submission', {
        method: 'POST',
        body: JSON.stringify({
          jobKey: args.item.jobKey,
          externalRef,
          reason: `Skyvern clicked submit but did not verify portal confirmation: ${reason}`,
        }),
      }).catch(() => {});
      await reportTask(args.item, 'SUBMIT_UNVERIFIED', 'SKYVERN_SUBMIT_UNVERIFIED', {
        provider,
        stageReport: args.stageReport,
        lastError: reason,
      });
      await report(args.item.jobKey, 'Skyvern klickade submit men verifierade inte', reason);
    } else {
      await report(args.item.jobKey, 'Skyvern kunde inte slutföra', reason);
    }
    return { attempted: true, submitted: false, clickedSubmit, runId, appUrl: current.app_url, reason };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (isLlmCapacityError(message)) {
      const cooldownUntil = Date.now() + llmCapacityCooldownMs(message);
      await saveWorkerState('skyvern:cooldown', cooldownUntil).catch(() => {});
    }
    await report(args.item.jobKey, 'Skyvern fallback misslyckades', message);
    await deadLetter(args.item.jobKey, 'skyvern_fallback_error', message, {
      applyUrl: args.item.applyUrl,
      provider,
      stageReport: args.stageReport,
    });
    return { attempted: true, submitted: false, reason: message };
  } finally {
    scheduleLocalSkyvernShutdown();
  }
}
