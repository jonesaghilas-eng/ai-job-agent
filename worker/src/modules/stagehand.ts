/**
 * Stagehand module: Browserbase/Stagehand AI assist layer for DOM observe/act,
 * local Stagehand-owned browser full-apply, and related utilities.
 *
 * Extracted from ../index.ts — imports shared utilities from there.
 */
import { chromium, type Page } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
import { resolveStagehandModel } from '../stagehand-model.js';
import type { QueueItem, Session, StageReport } from './types.js';
import { api } from './api-client.js';
import { report, reportTask, deadLetter, capture, reportSkipped } from './reporter.js';
import { sleep, safeProfileKey, localProfileKey } from './browser-session.js';
import { splitName } from './form-filler.js';
import { normalizeApplyUrl, providerForUrl, isJobClosedText } from './url-utils.js';
import { isLlmCapacityError, llmCapacityCooldownMs } from './skyvern.js';
import { markSubmittedByWorker } from './submit-auth.js';
import { saveWorkerState, registerHydration } from './worker-state.js';
import { isHardVerificationBlockerText } from './verification.js';
import { logger } from './logger.js';

const log = logger('stagehand');

// ── Constants ──────────────────────────────────────────────────────────────────
const USER_DATA_DIR = process.env.USER_DATA_DIR ?? './nexus-profile';
const BB_API_KEY = process.env.BROWSERBASE_API_KEY ?? '';
const BB_PROJECT_ID = process.env.BROWSERBASE_PROJECT_ID ?? '';
const STAGEHAND_ENABLED = process.env.STAGEHAND_ENABLED !== 'false';
const STAGEHAND_MODEL = process.env.STAGEHAND_MODEL ?? 'openai/gpt-5';
// Local Stagehand: run the AI act/observe/extract layer without Browserbase. The
// reliable path is "Stagehand owns Chromium"; CDP-attach stays opt-in only.
const STAGEHAND_LOCAL = process.env.STAGEHAND_LOCAL !== 'false';
const STAGEHAND_LOCAL_OWNED = process.env.STAGEHAND_LOCAL_OWNED !== 'false';
const STAGEHAND_LLM_API_KEY = process.env.STAGEHAND_LLM_API_KEY ?? '';
// DeepSeek is OpenAI-compatible — point Stagehand's LLM client at its endpoint so the
// DOM observe/act layer runs on DeepSeek (no OpenAI/Anthropic, no vision needed).
const STAGEHAND_LLM_BASE_URL = process.env.STAGEHAND_LLM_BASE_URL ?? 'https://api.deepseek.com/v1';
const STAGEHAND_LOCAL_MODEL = process.env.STAGEHAND_LOCAL_MODEL ?? 'deepseek-chat';
const STAGEHAND_CDP_PORT = Number(process.env.STAGEHAND_CDP_PORT ?? '9222');
// Local Stagehand via CDP is intentionally guarded behind a second flag. Empirical
// verification showed that exposing CDP for a Playwright persistent context breaks
// Playwright's own control pipe in our Railway setup. Keep it off unless we later
// refactor to Stagehand-owned browser sessions.
const STAGEHAND_LOCAL_CDP = process.env.STAGEHAND_LOCAL_CDP === 'true';
const stagehandLocalReady = STAGEHAND_ENABLED && STAGEHAND_LOCAL && STAGEHAND_LOCAL_CDP;
const STAGEHAND_MODE = (process.env.STAGEHAND_MODE ?? 'dom') as 'dom' | 'hybrid';
const STAGEHAND_MAX_STEPS = Number(process.env.STAGEHAND_MAX_STEPS ?? '8');
const STAGEHAND_TOOL_TIMEOUT_MS = Number(process.env.STAGEHAND_TOOL_TIMEOUT_MS ?? '45000');
const STAGEHAND_OWNED_MAX_STEPS = Number(process.env.STAGEHAND_OWNED_MAX_STEPS ?? '28');
// DeepSeek is text-only: fail fast on hung tools (a dead CDP frame otherwise burns
// 90s × 28 steps) and hard-cap the whole owned run so the chain reaches normal retry/diagnostics.
const STAGEHAND_OWNED_TOOL_TIMEOUT_MS = Number(process.env.STAGEHAND_OWNED_TOOL_TIMEOUT_MS ?? '30000');
const STAGEHAND_OWNED_DEADLINE_MS = Number(process.env.STAGEHAND_OWNED_DEADLINE_MS ?? String(6 * 60 * 1000));
// Production default: deterministic Playwright first, Stagehand as assist/fallback.
// Stagehand-first is powerful but less predictable around login/reset-code flows.
export const STAGEHAND_OWNED_FIRST = process.env.STAGEHAND_OWNED_FIRST === 'true';

// ── Global cooldown (shared with skyvern.ts) ───────────────────────────────────
let stagehandGlobalCooldownUntil = 0;

registerHydration('stagehand:cooldown', (value) => {
  if (typeof value === 'number') stagehandGlobalCooldownUntil = value;
});

// ── Name shim (for Stagehand-owned pages) ──────────────────────────────────────
const NAME_SHIM_SCRIPT = String.raw`globalThis.__name = globalThis.__name || ((fn, name) => { try { Object.defineProperty(fn, 'name', { value: name, configurable: true }); } catch (e) {} return fn; });`;

// For pages we did not create (Stagehand's own browser): inject the shim into the
// CURRENT document right before running serialized-closure evaluates on it.
async function ensurePageNameShim(page: { evaluate(fn: string): Promise<unknown> }): Promise<void> {
  await page.evaluate(NAME_SHIM_SCRIPT).catch(() => {});
}

// ── Chrome path helper ─────────────────────────────────────────────────────────
function ensureStagehandChromePath(): void {
  if (process.env.CHROME_PATH && fs.existsSync(process.env.CHROME_PATH)) return;
  try {
    const executablePath = chromium.executablePath();
    if (executablePath && fs.existsSync(executablePath)) {
      process.env.CHROME_PATH = executablePath;
    }
  } catch {
    // Stagehand will report the actionable startup error if Playwright has no browser.
  }
}

// ── Types ──────────────────────────────────────────────────────────────────────
type StagehandObserveResult = { selector?: string; description?: string; method?: string; arguments?: string[] };
type StagehandClient = {
  init: () => Promise<void>;
  close: (opts?: { force?: boolean }) => Promise<void>;
  agent: (opts?: Record<string, unknown>) => {
    execute: (opts: Record<string, unknown>) => Promise<{
      success?: boolean;
      completed?: boolean;
      message?: string;
      actions?: Array<Record<string, unknown>>;
    }>;
  };
  // DOM layer (works with any text LLM incl. DeepSeek — no vision/CUA needed).
  page?: {
    observe: (instruction: string) => Promise<StagehandObserveResult[]>;
    act: (action: string | StagehandObserveResult) => Promise<{ success?: boolean }>;
    goto?: (url: string, opts?: Record<string, unknown>) => Promise<unknown>;
    url?: () => string;
  };
};

import type { StagehandOwnedPage, StagehandOwnedResult } from './types.js';

// ── Stagehand DOM assist ───────────────────────────────────────────────────────

/**
 * DeepSeek-powered DOM assist: no vision, no CUA agent. Stagehand's observe/act run
 * over the page's accessibility tree (text) via DeepSeek to fill remaining required
 * fields and submit. Best-effort and additive — any failure just returns not-progressed
 * and the deterministic path/human handoff continues. (Single-page forms; multi-step
 * progress on the worker's own tab isn't shared with Stagehand's tab.)
 */
export async function stagehandDomAssist(args: {
  stagehand: StagehandClient;
  page: Page;
  item: QueueItem;
  purpose: string;
}): Promise<{ attempted: boolean; progressed: boolean }> {
  const sh = args.stagehand;
  if (!sh.page) return { attempted: false, progressed: false };
  const v = stagehandVariables(args.item);
  const vars =
    `Kandidat: namn="${v.fullName?.value ?? ''}", förnamn="${v.firstName?.value ?? ''}", ` +
    `efternamn="${v.lastName?.value ?? ''}", e-post="${v.email?.value ?? ''}".`;
  const beforeUrl = args.page.url();
  try {
    await report(args.item.jobKey, 'DeepSeek DOM-assist', args.purpose);
    // Land Stagehand's tab on the same form (shared browser session/cookies).
    if (sh.page.goto) await sh.page.goto(args.page.url(), { waitUntil: 'domcontentloaded' }).catch(() => {});
    if (args.purpose !== 'submit') {
      const targets = await sh.page
        .observe(
          `Hitta ALLA tomma obligatoriska fält i jobbansökningsformuläret som ska fyllas i. ${vars} ` +
            'Svara Ja på frågor om man fyllt 18 år, har rätt att arbeta, och är införstådd i schemat. ' +
            'Kryssa obligatoriska samtyckes-/villkorsrutor. Gissa ALDRIG personnummer, referenser, betyg, ' +
            'datum, löneanspråk eller andra fakta som inte finns i variablerna.',
        )
        .catch(() => [] as StagehandObserveResult[]);
      for (const t of targets.slice(0, 25)) {
        await sh.page.act(t).catch(() => ({}));
      }
    }
    if (args.purpose === 'submit' || args.purpose === 'full_apply') {
      const submit = await sh.page
        .observe('Hitta knappen som skickar in jobbansökan (Skicka ansökan / Submit application / Send).')
        .catch(() => [] as StagehandObserveResult[]);
      if (submit[0]) await sh.page.act(submit[0]).catch(() => ({}));
    }
    await args.page.waitForTimeout(1500).catch(() => {});
    const nowUrl = sh.page.url ? sh.page.url() : beforeUrl;
    const progressed = nowUrl !== beforeUrl;
    await report(args.item.jobKey, progressed ? 'DeepSeek DOM-assist gick vidare' : 'DeepSeek DOM-assist klar');
    return { attempted: true, progressed };
  } catch (e) {
    await report(args.item.jobKey, 'DeepSeek DOM-assist fel', e instanceof Error ? e.message : String(e));
    return { attempted: true, progressed: false };
  }
}

// ── Stagehand client creation ──────────────────────────────────────────────────

export async function createStagehandClient(session: Session | null, item: QueueItem): Promise<StagehandClient | null> {
  if (!STAGEHAND_ENABLED) return null;
  const useCloud = Boolean(session?.sessionId && BB_API_KEY);
  const localKey = item.stagehandLlm?.apiKey || STAGEHAND_LLM_API_KEY;
  // Cloud (Browserbase) OR local (attach to the worker's own Chromium via CDP + a
  // DeepSeek key to drive the DOM observe/act layer).
  if (!useCloud && !(stagehandLocalReady && localKey)) return null;
  try {
    ensureStagehandChromePath();
    const { Stagehand } = await import('@browserbasehq/stagehand');
    const stagehandLog = (line: { message?: string; category?: string }) => {
      if (line?.message && /error|warn|captcha|action/i.test(line.message)) {
        log.info({ message: `stagehand: ${line.message}`, jobKey: item.jobKey });
      }
    };
    const stgModel = localKey ? stagehandDeepseekModel(item) : STAGEHAND_MODEL;
    const isVision = typeof stgModel === 'string' ? stgModel.includes('vl') : stgModel.modelName.includes('vl');
    let config: Record<string, unknown>;
    if (useCloud) {
      config = {
        env: 'BROWSERBASE',
        apiKey: BB_API_KEY,
        projectId: BB_PROJECT_ID || undefined,
        browserbaseSessionID: session!.sessionId,
        // Prefer the user's DeepSeek key (native "deepseek/<model>" route) over the
        // env-configured cloud model — see stagehandDeepseekModel for why no llmClient.
        model: stgModel,
        selfHeal: true,
        enableVisuals: isVision,
        waitForCaptchaSolves: true,
        keepAlive: true,
        disablePino: true,
        logger: stagehandLog,
      };
    } else {
      // LOCAL: attach to the worker's own Chromium via CDP (shared cookies/session)
      // and drive the DOM observe/act layer with the user's DeepSeek model — native
      // v3 route, no custom llmClient (root AISdkClient lacks getLanguageModel).
      config = {
        env: 'LOCAL',
        model: stgModel,
        localBrowserLaunchOptions: { cdpUrl: `http://127.0.0.1:${STAGEHAND_CDP_PORT}` },
        selfHeal: true,
        enableVisuals: isVision,
        disablePino: true,
        logger: stagehandLog,
      };
    }
    const stagehand = new Stagehand(config as unknown as ConstructorParameters<typeof Stagehand>[0]) as unknown as StagehandClient;
    await stagehand.init();
    return stagehand;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    await report(item.jobKey, `${useCloud ? 'Browserbase' : 'Lokal'} Stagehand-assist kunde inte starta`, msg);
    return null;
  }
}

// ── Stagehand variables & facts ────────────────────────────────────────────────

export function stagehandVariables(item: QueueItem): Record<string, { value: string; description: string }> {
  const account = item.applyAccount;
  const email = account?.email?.trim() ?? '';
  const password = account?.password?.trim() ?? '';
  const phone = account?.phone?.trim() || item.applyProfile?.phone?.trim() || '';
  const { fullName, firstName, lastName } = splitName(account?.name, email);
  const variables: Record<string, { value: string; description: string }> = {
    jobTitle: { value: item.title, description: 'Job title being applied for' },
    company: { value: item.company, description: 'Company/employer name' },
    email: { value: email, description: 'Candidate email address to use in application forms and candidate accounts' },
    password: { value: password, description: 'Candidate account password only when a job portal requires login or account creation' },
    phone: { value: phone, description: 'Candidate phone number' },
    fullName: { value: fullName, description: 'Candidate full name' },
    firstName: { value: firstName, description: 'Candidate first/given name' },
    lastName: { value: lastName, description: 'Candidate last/family name' },
  };
  for (const [key, raw] of Object.entries(item.applyProfile ?? {})) {
    const value = String(raw || '').trim();
    if (!value || variables[key]) continue;
    variables[key] = { value, description: `Reusable candidate application info: ${key.replace(/_/g, ' ')}` };
  }
  for (const [key, raw] of Object.entries(item.transientAnswers ?? {})) {
    const value = String(raw || '').trim();
    if (!value || variables[key]) continue;
    variables[key] = { value, description: `One-time waitpoint answer for this application only: ${key.replace(/_/g, ' ')}` };
  }
  return variables;
}

/**
 * Literal candidate facts for the agent instruction. Everything here is
 * NON-secret (name/email/phone/profile answers) — inlining the real values
 * sidesteps %variable% substitution entirely, which live runs showed failing
 * ("Efternamn måste anges" while %lastName% never resolved). The password stays
 * a %password% variable so it never appears in prompts or logs.
 */
export function stagehandFactsBlock(item: QueueItem): string {
  const lines = Object.entries(stagehandVariables(item))
    .filter(([key, v]) => key !== 'password' && String(v.value ?? '').trim())
    .map(([key, v]) => `- ${v.description || key}: ${String(v.value).trim()}`);
  if (lines.length === 0) return '';
  return `\nCandidate facts (use these EXACT literal values when filling fields — do not use %placeholders% for them):\n${lines.join('\n')}`;
}

// ── Stagehand assist (orchestrator) ────────────────────────────────────────────

export async function stagehandAssist(args: {
  stagehand: StagehandClient | null;
  page: Page;
  item: QueueItem;
  purpose: 'find_form' | 'prepare_form' | 'fill_missing' | 'advance' | 'submit' | 'repair_after_submit' | 'full_apply';
  provider: string;
  detail?: string;
}): Promise<{ attempted: boolean; progressed: boolean; message?: string; actions?: number }> {
  if (!args.stagehand) return { attempted: false, progressed: false };
  // Local DeepSeek: no vision CUA agent — route to the DOM observe/act layer.
  if (stagehandLocalReady && args.stagehand.page) {
    return stagehandDomAssist({ stagehand: args.stagehand, page: args.page, item: args.item, purpose: args.purpose });
  }
  const beforeUrl = args.page.url();
  const beforeFields = await args.page
    .locator('input:not([type=hidden]):not([type=submit]):not([type=button]), textarea, select, [contenteditable="true"]')
    .count()
    .catch(() => 0);

  const purposeInstruction: Record<typeof args.purpose, string> = {
    find_form:
      'Find the real job application path on this page. Click Apply/Ansök/Send CV/Start application, follow popups if needed, and stop as soon as the actual application form, file upload, login/account page, or confirmation page is visible. Prefer email/manual application over social login. Do not click a final submit button.',
    prepare_form:
      'Inspect the full visible application form before submit. Fill any remaining safe fields using the provided variables, select neutral truthful options, accept required privacy/terms boxes, and scroll/reveal hidden sections if needed. Do not click final submit.',
    fill_missing:
      'Fill remaining visible application fields using the provided variables and truthful conservative answers. Accept required privacy/terms checkboxes, choose reasonable neutral dropdowns, and do not invent certifications, personal identity numbers, dates, references, or legal facts that are not present. Do not click final submit.',
    advance:
      'The current form step seems complete but normal selectors did not find the next action. Click the next/continue/save-and-continue action if it is clearly part of the application flow. Do not click final submit.',
    submit:
      'The application has submit authorization. Click the final submit/send application button only if it clearly sends this job application. Do not click unrelated navigation, social login, newsletter, or withdraw buttons.',
    repair_after_submit:
      'A submit attempt happened but the portal did not show a clear confirmation. Inspect visible validation errors and fix anything safe using the provided variables. If there is a clear final submit/send application button after repairs, click it. Stop on missing truthful facts, CAPTCHA, BankID, 2FA, or verification codes.',
    full_apply:
      'Take over the visible job application flow end-to-end from the current page. Fill every safe application field using the provided variables, upload/use already uploaded documents when present, accept required privacy/terms, continue through application steps, create or log in to candidate accounts when email/password fields are visible and credentials are provided, and click final submit/send application when the form is complete. Stop only for CAPTCHA not solved by Browserbase, BankID, 2FA, email/SMS verification codes, or missing truthful personal facts. Finish only when a portal confirmation/thank-you/received message is visible or when a hard blocker remains.',
  };
  const systemPrompt = [
    'You are the Browserbase Playground layer embedded inside a production job-application worker.',
    'Stay on the employer/job portal and complete the application flow as autonomously as possible.',
    'Use the provided variables for identity/account fields. Never fabricate unavailable truthful facts.',
    'Hard stop instead of guessing on BankID, 2FA, email verification codes, national ID/personnummer, references, or CAPTCHA that Browserbase has not solved.',
    'Never mark success yourself; the host worker verifies portal confirmation after your actions.',
  ].join(' ');

  try {
    await args.page.bringToFront().catch(() => {});
    await report(args.item.jobKey, 'Browserbase Playground-assist', `${args.provider} · ${args.purpose}${args.detail ? ` · ${args.detail}` : ''}`);
    // No model override here: the Stagehand constructor already carries the right
    // LLM (user's DeepSeek). Overriding with STAGEHAND_MODEL (openai/gpt-5) would
    // demand an OpenAI key this deployment doesn't have.
    const agent = args.stagehand.agent({
      mode: STAGEHAND_MODE,
      systemPrompt,
    });
    const result = await agent.execute({
      page: args.page,
      instruction: purposeInstruction[args.purpose],
      variables: stagehandVariables(args.item),
      maxSteps: args.purpose === 'full_apply' ? Math.max(STAGEHAND_MAX_STEPS, 16) : STAGEHAND_MAX_STEPS,
      toolTimeout: STAGEHAND_TOOL_TIMEOUT_MS,
      useSearch: false,
      highlightCursor: false,
    });
    await args.page.waitForLoadState('domcontentloaded', { timeout: 12_000 }).catch(() => {});
    await args.page.waitForTimeout(1200);
    const afterFields = await args.page
      .locator('input:not([type=hidden]):not([type=submit]):not([type=button]), textarea, select, [contenteditable="true"]')
      .count()
      .catch(() => 0);
    const progressed =
      args.page.url() !== beforeUrl ||
      afterFields > beforeFields ||
      Boolean(result.success || result.completed);
    await report(
      args.item.jobKey,
      progressed ? 'Playground-assist gjorde framsteg' : 'Playground-assist hittade inget nytt steg',
      `${result.actions?.length ?? 0} actions${result.message ? ` · ${String(result.message).slice(0, 180)}` : ''}`,
    );
    return { attempted: true, progressed, message: result.message, actions: result.actions?.length };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    await report(args.item.jobKey, 'Playground-assist misslyckades', msg);
    return { attempted: true, progressed: false, message: msg };
  }
}

// ── Cookie banner dismissal ────────────────────────────────────────────────────

export async function dismissCookieBanner(page: { evaluate(fn: string) : Promise<unknown> }): Promise<boolean> {
  // String evaluator: tsx/esbuild's __name wrapper breaks serialized closures in
  // the page (see extractFieldCandidates), which made this silently return false.
  const clicked = await page.evaluate(String.raw`(() => {
    const visible = (element) => {
      const rect = element.getBoundingClientRect();
      const style = window.getComputedStyle(element);
      return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
    };
    const normalize = (value) => value.toLowerCase().replace(/\s+/g, ' ').trim();
    const choices = Array.from(document.querySelectorAll('button, [role="button"], input[type="button"]')).filter(visible);
    const labels = [
      'neka alla icke-nödvändiga cookies', 'reject non-essential cookies', 'only necessary cookies',
      'acceptera alla cookies', 'godkänn alla cookies', 'accept all cookies', 'accept all',
    ];
    for (const label of labels) {
      const button = choices.find((candidate) => normalize(candidate.textContent || candidate.getAttribute('value') || '').includes(label));
      if (!button) continue;
      button.click();
      return true;
    }
    return false;
  })()`).catch(() => false);
  return clicked === true;
}

// ── Local Stagehand profile management ─────────────────────────────────────────

export function localStagehandProfileDir(item: QueueItem): string {
  return path.join(USER_DATA_DIR, `${safeProfileKey(localProfileKey(item))}-stagehand`);
}

export async function stopStagehandProfileBrowser(profileDir: string): Promise<void> {
  const pidFile = path.join(profileDir, 'chrome.pid');
  let pid = 0;
  try {
    pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    if (Number.isInteger(pid) && pid > 1) process.kill(pid, 'SIGTERM');
  } catch {
    // Missing/stale pid is expected after a clean Stagehand close.
  }
  if (pid > 1) {
    for (let attempt = 0; attempt < 20; attempt++) {
      try {
        process.kill(pid, 0);
        await sleep(100);
      } catch {
        pid = 0;
        break;
      }
    }
    if (pid > 1) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* already stopped */ }
    }
  }
  for (const name of ['SingletonLock', 'SingletonCookie', 'SingletonSocket', 'chrome.pid']) {
    try { fs.unlinkSync(path.join(profileDir, name)); } catch { /* already absent */ }
  }
}

// ── Stagehand LLM key & model ──────────────────────────────────────────────────

export function stagehandLocalKey(item: QueueItem): string {
  return item.stagehandLlm?.apiKey || STAGEHAND_LLM_API_KEY;
}

/**
 * Stagehand v3 model config for the user's DeepSeek key. IMPORTANT: do NOT pass a
 * custom llmClient — the package root exports the legacy AISdkClient (only
 * createChatCompletion), and the v3 agent requires getLanguageModel(), which is why
 * agent runs died with MissingLLMConfigurationError. The native "deepseek/<model>"
 * route makes Stagehand build its own v3 client via @ai-sdk/deepseek internally.
 */
export function stagehandDeepseekModel(item: QueueItem): { modelName: string; apiKey: string; baseURL?: string } {
  return resolveStagehandModel(item.stagehandLlm, {
    apiKey: stagehandLocalKey(item),
    baseUrl: STAGEHAND_LLM_BASE_URL,
    model: STAGEHAND_LOCAL_MODEL,
  });
}

// ── Stagehand-owned page utilities ─────────────────────────────────────────────

export async function visibleValidationErrorsStagehand(page: StagehandOwnedPage): Promise<string[]> {
  await ensurePageNameShim(page);
  return page.evaluate(() => {
    const visible = (el: Element) => {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
    };
    const selectors = [
      '.wpcf7-not-valid-tip',
      '.wpcf7 form.invalid .wpcf7-response-output',
      '.elementor-message-danger',
      '.wpforms-error',
      '.gfield_validation_message',
      '.validation_message',
      '.error',
      '[class*="error" i]',
      '[class*="invalid" i]',
      '[class*="critical" i]',
      '[data-error]',
      '.invalid-feedback',
      '[role="alert"]',
      '[aria-invalid="true"]',
    ];
    const errors = new Set<string>();
    for (const selector of selectors) {
      for (const node of Array.from(document.querySelectorAll(selector))) {
        if (!visible(node)) continue;
        const text = (node.textContent || '').replace(/\s+/g, ' ').trim();
        if (text && /(required|obligator|måste|saknas|invalid|fel|error|valid|fyll|ange|required field|not valid)/i.test(text)) {
          errors.add(text.slice(0, 220));
        }
      }
    }
    for (const el of Array.from(document.querySelectorAll('input, textarea, select')) as Array<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) {
      if (!visible(el) || !('validationMessage' in el) || !el.validationMessage) continue;
      errors.add(el.validationMessage.slice(0, 220));
    }
    return Array.from(errors).slice(0, 8);
  }).catch(() => []);
}

export async function countFillableFieldsStagehand(page: StagehandOwnedPage): Promise<number> {
  await ensurePageNameShim(page);
  return page.evaluate(() => {
    const visible = (el: Element) => {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
    };
    return Array.from(document.querySelectorAll('input:not([type=hidden]):not([type=submit]):not([type=button]), textarea, select, [contenteditable="true"]'))
      .filter((el) => visible(el)).length;
  }).catch(() => 1);
}

export async function stagehandPageStillNeedsWork(page: StagehandOwnedPage): Promise<boolean> {
  return page.evaluate(() => {
    const visible = (el: Element) => {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
    };
    const fields = Array.from(document.querySelectorAll('input:not([type=hidden]):not([type=submit]):not([type=button]), textarea, select, [contenteditable="true"]'))
      .filter((el) => visible(el));
    const actions = Array.from(document.querySelectorAll('button, a, input[type=submit], input[type=button], [role=button]'))
      .filter((el) => visible(el))
      .map((el) => `${el.textContent || ''} ${(el as HTMLInputElement).value || ''} ${el.getAttribute('aria-label') || ''}`.replace(/\s+/g, ' ').trim())
      .filter((label) => /(skapa|registrera|logga in|sign in|login|create|continue|fortsätt|nästa|next|skicka|submit|ansök|apply|spara profil)/i.test(label))
      .filter((label) => !/(avbryt|cancel|tillbaka|back|withdraw)/i.test(label));
    return fields.length > 0 || actions.length > 0;
  }).catch(() => false);
}

export async function verifySubmittedStagehand(page: StagehandOwnedPage, beforeUrl: string): Promise<boolean> {
  await ensurePageNameShim(page);
  const deadline = Date.now() + 18_000;
  while (Date.now() < deadline) {
    const url = page.url();
    // URL tokens must be CONFIRMATION-specific. "application"/"klar"/"complete" match
    // plain form URLs (ApplicationForm.aspx marked BILIA applied without submitting).
    if (url !== beforeUrl && /thank|tack\b|success|received|confirmation|submitted/i.test(url)) return true;
    const text = await page.evaluate(() => document.body?.innerText?.replace(/\s+/g, ' ').slice(0, 6000) || '').catch(() => '');
    if (/(tack för din ansökan|tack för att du ansökte|tack.*vi (har )?(tagit emot|mottagit)|ansökan (har )?(skickats|mottagits|registrerats|tagits emot)|din ansökan är (skickad|mottagen|registrerad)|vi har (tagit emot|mottagit) din ansökan|bekräftelse.*ansökan|thank you for (your )?appl|thanks for applying|application (was )?(received|submitted|sent|complete)|your application has been|we('|’)ve received your application|we have received your application)/i.test(String(text))) {
      return true;
    }
    const selectorHit = await page.evaluate(() => {
      const visible = (el: Element) => {
        const rect = el.getBoundingClientRect();
        const style = window.getComputedStyle(el);
        return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
      };
      return [
        '.wpcf7-mail-sent-ok',
        '.wpcf7 form.sent .wpcf7-response-output',
        '.elementor-message-success',
        '.wpforms-confirmation-container-full',
        '.wpforms-confirmation-scroll',
        '.gform_confirmation_message',
        '.ff-message-success',
        '.frm_message',
        '.success',
        '.submitted',
        '[data-testid*="success" i]',
        '[class*="success" i]',
        '[role="status"]',
        '[aria-live]',
      ].some((selector) => Array.from(document.querySelectorAll(selector))
        .some((node) => visible(node) && /(tack|thank|sent|success|mottag|skick|received|confirmation|klart|done)/i.test(node.textContent || '')));
    }).catch(() => false);
    if (selectorHit) return true;
    await page.waitForTimeout(1000);
  }
  return false;
}

export async function softSubmitSuccessStagehand(page: StagehandOwnedPage): Promise<boolean> {
  if ((await visibleValidationErrorsStagehand(page)).length > 0) return false;
  return (await countFillableFieldsStagehand(page)) === 0;
}

// ── Stagehand-owned page repair & submit ───────────────────────────────────────

export async function repairAndSubmitStagehandPage(page: StagehandOwnedPage, item: QueueItem): Promise<{ changed: number; clickedSubmit: boolean }> {
  const account = item.applyAccount;
  const email = account?.email?.trim() ?? '';
  const phoneRaw = account?.phone?.trim() || item.applyProfile?.phone?.trim() || '';
  const phone = phoneRaw.replace(/^\+46/, '0').replace(/[^\d+]/g, '');
  const { fullName, firstName, lastName } = splitName(account?.name, email);
  const profile = item.applyProfile ?? {};
  return page.evaluate((data) => {
    const norm = (value: string) => (value || '').toLowerCase().replace(/\s+/g, ' ').trim();
    const visible = (el: Element) => {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
    };
    const text = (node: Element | null) => node?.textContent?.replace(/\s+/g, ' ').trim() || '';
    const labelFor = (el: Element) => {
      const e = el as HTMLInputElement;
      return [
        e.getAttribute('aria-label') || '',
        e.getAttribute('placeholder') || '',
        e.getAttribute('title') || '',
        e.id ? text(document.querySelector(`label[for="${CSS.escape(e.id)}"]`)) : '',
        text(e.closest('label')),
        text(e.closest('.field, .form-group, .form-field, .form-row, fieldset, div')),
        e.name || e.id || '',
      ].filter(Boolean).join(' ').slice(0, 220);
    };
    const setValue = (el: Element, value: string) => {
      if (!value) return false;
      const editable = el as HTMLElement;
      if (editable.getAttribute('contenteditable') === 'true') {
        if (editable.textContent?.trim() === value) return false;
        editable.focus();
        editable.textContent = value;
      } else {
        const input = el as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
        if ('value' in input && String(input.value || '').trim() === value) return false;
        const proto = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        if (setter && !(input instanceof HTMLSelectElement)) setter.call(input, value);
        else input.value = value;
        (input as HTMLElement).focus?.();
      }
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: value }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      el.dispatchEvent(new Event('blur', { bubbles: true }));
      return true;
    };
    const answerFor = (label: string, tag: string, type: string) => {
      const l = norm(label);
      if (data.email && (type === 'email' || /e-?post|email|mailadress|mail\b/.test(l))) return data.email;
      if (data.firstName && /förnamn|fornamn|first name|given name/.test(l)) return data.firstName;
      if (data.lastName && /efternamn|last name|surname|family name/.test(l)) return data.lastName;
      if (data.fullName && /(^|\b)(namn|name|fullständigt namn|fullstandigt namn|full name)\b/.test(l) && !/förnamn|fornamn|efternamn|first|last|surname/.test(l)) return data.fullName;
      if (data.phone && (type === 'tel' || /telefon|phone|mobil/.test(l))) return data.phone;
      for (const [key, value] of Object.entries(data.profile)) {
        if (!value) continue;
        const words = norm(key.replace(/_/g, ' '));
        if (words.length > 2 && l.includes(words)) return String(value);
      }
      if (/salary|lön|lon|ersättning|compensation|pay expectation/.test(l)) return 'Enligt kollektivavtal eller enligt överenskommelse';
      if (/start|available|availability|tillgänglig|tillganglig|börja|borja|notice|uppsägning|uppsagning/.test(l)) return 'Omgående eller enligt överenskommelse';
      if (/source|heard|hittade|kanal|referrer|var såg|var sag/.test(l)) return 'Arbetsförmedlingen / Platsbanken';
      if (/language|språk|sprak/.test(l)) return 'Svenska och engelska';
      if (/work authorization|right to work|arbetstillstånd|arbetstillstand|rätt att arbeta|ratt att arbeta/.test(l)) return 'Ja';
      if (tag === 'textarea' && /motivation|cover letter|personligt brev|why|varför|varfor|beskriv|describe|summary/.test(l)) {
        return 'Jag är intresserad av rollen och kan bidra med servicekänsla, ansvarstagande och snabb inlärning. Se även bifogat CV och personligt brev.';
      }
      return '';
    };
    let changed = 0;
    for (const el of Array.from(document.querySelectorAll('input, textarea, [contenteditable="true"]')) as Element[]) {
      if (!visible(el)) continue;
      const input = el as HTMLInputElement;
      const type = (input.type || el.tagName).toLowerCase();
      if (['hidden', 'submit', 'button', 'image', 'reset', 'file', 'checkbox', 'radio', 'password'].includes(type)) continue;
      const answer = answerFor(labelFor(el), el.tagName.toLowerCase(), type);
      if (answer && setValue(el, answer)) changed++;
    }
    for (const select of Array.from(document.querySelectorAll('select')) as HTMLSelectElement[]) {
      if (!visible(select) || select.disabled) continue;
      if (select.value && !/^(choose|select|välj|--)/i.test(select.selectedOptions[0]?.textContent || '')) continue;
      const label = norm(labelFor(select));
      const options = Array.from(select.options).filter((o) => o.value && !o.disabled && !/^(choose|select|välj|--)/i.test(o.text || o.value));
      const option =
        options.find((o) => /sverige|sweden|svenska|swedish|arbetsförmedlingen|arbetsformedlingen|platsbanken/i.test(`${o.text} ${o.value}`)) ||
        (/(hänvisats|referred|anställd|employee|körkort|driver|license|criminal|belastning|record)/.test(label)
          ? options.find((o) => /nej|no|not|saknar/i.test(`${o.text} ${o.value}`))
          : options.find((o) => /ja|yes|accept|agree|godkänner|0|omgående/i.test(`${o.text} ${o.value}`))) ||
        options.find((o) => /other|annat|övrigt/i.test(`${o.text} ${o.value}`));
      if (!option) continue;
      select.value = option.value;
      select.dispatchEvent(new Event('input', { bubbles: true }));
      select.dispatchEvent(new Event('change', { bubbles: true }));
      changed++;
    }
    for (const box of Array.from(document.querySelectorAll('input[type="checkbox"]')) as HTMLInputElement[]) {
      if (!visible(box) || box.disabled || box.checked) continue;
      const label = norm(labelFor(box));
      if (/newsletter|nyhetsbrev|marketing|erbjudanden|kampanj/.test(label)) continue;
      if (box.required || box.getAttribute('aria-required') === 'true' || /terms|privacy|gdpr|consent|villkor|integritet|personuppgift|samtycke|policy/.test(label)) {
        box.checked = true;
        box.dispatchEvent(new Event('input', { bubbles: true }));
        box.dispatchEvent(new Event('change', { bubbles: true }));
        changed++;
      }
    }
    const buttons = Array.from(document.querySelectorAll('button, input[type="submit"], [role="button"]')) as HTMLElement[];
    const submit = buttons.find((button) => visible(button) && /(skicka in|skicka ansökan|submit application|send application|slutför ansökan|complete application|send)$/i.test(norm(button.textContent || button.getAttribute('value') || button.getAttribute('aria-label') || '')));
    if (submit) {
      submit.scrollIntoView({ block: 'center', inline: 'center' });
      submit.click();
      return { changed, clickedSubmit: true };
    }
    return { changed, clickedSubmit: false };
  }, { email, phone, fullName, firstName, lastName, profile }).catch(() => ({ changed: 0, clickedSubmit: false }));
}

// ── Stagehand capture (diagnostics) ────────────────────────────────────────────

export async function captureStagehand(page: StagehandOwnedPage, extra?: Record<string, unknown>): Promise<Record<string, unknown>> {
  await ensurePageNameShim(page);
  const diag: Record<string, unknown> = { ...(extra ?? {}) };
  try { diag.url = page.url(); } catch { /* ignore */ }
  try { diag.title = await page.title(); } catch { /* ignore */ }
  try {
    const text = await page.evaluate(() => document.body?.innerText || '');
    diag.domText = String(text).replace(/\s+/g, ' ').slice(0, 3000);
  } catch { /* ignore */ }
  try {
    const buf = await page.screenshot({ type: 'jpeg', quality: 40 });
    if (buf.length < 400_000) diag.screenshot = `data:image/jpeg;base64,${buf.toString('base64')}`;
  } catch { /* ignore */ }
  return diag;
}

// ── Local Stagehand-owned full apply ───────────────────────────────────────────

export async function runLocalStagehandOwnedFullApply(args: {
  item: QueueItem;
  provider: string;
  stageReport: StageReport[];
  reason: string;
}): Promise<StagehandOwnedResult> {
  if (!STAGEHAND_ENABLED || !STAGEHAND_LOCAL || !STAGEHAND_LOCAL_OWNED) {
    await report(args.item.jobKey, 'Lokal Stagehand ej aktiv', 'STAGEHAND_ENABLED/STAGEHAND_LOCAL/STAGEHAND_LOCAL_OWNED är avstängt.');
    return { attempted: false, submitted: false, reason: 'stagehand_local_owned_disabled' };
  }
  if (Date.now() < stagehandGlobalCooldownUntil) {
    return {
      attempted: false,
      submitted: false,
      reason: `stagehand_model_cooldown_until_${new Date(stagehandGlobalCooldownUntil).toISOString()}`,
    };
  }
  const localKey = stagehandLocalKey(args.item);
  if (!localKey) {
    await report(args.item.jobKey, 'Lokal Stagehand saknar LLM-nyckel', 'Spara DeepSeek-nyckel i appen eller sätt STAGEHAND_LLM_API_KEY i Railway.');
    return { attempted: false, submitted: false, reason: 'stagehand_llm_key_missing' };
  }

  const profileDir = localStagehandProfileDir(args.item);
  try { fs.mkdirSync(profileDir, { recursive: true }); } catch { /* ignore */ }
  let stagehand: StagehandClient | null = null;
  let agentCv: { path?: string } | null = null;
  let sawSubmitEvidence = false;

  try {
    ensureStagehandChromePath();
    const { Stagehand } = await import('@browserbasehq/stagehand');
    const stgModel = stagehandDeepseekModel(args.item);
    const ownedLog = (line: { message?: string; category?: string }) => {
      if (line?.message && /error|warn|captcha|action|submit/i.test(line.message)) {
        log.info({ message: `stagehand-owned: ${line.message}`, jobKey: args.item.jobKey });
      }
      if (line?.message && /submit|skicka|send/i.test(line.message)) {
        sawSubmitEvidence = true;
      }
    };

    const config = {
      env: 'LOCAL' as const,
      model: stgModel,
      localBrowserLaunchOptions: {
        persistentContext: true,
        userDataDir: profileDir,
        headless: process.env.HEADLESS !== 'false' ? true : false,
        viewport: { width: 1280, height: 900 },
      },
      selfHeal: true,
      enableVisuals: false,
      disablePino: true,
      logger: ownedLog,
    };

    stagehand = new Stagehand(config as unknown as ConstructorParameters<typeof Stagehand>[0]) as unknown as StagehandClient;
    await stagehand.init();

    const page = stagehand.page as unknown as StagehandOwnedPage | undefined;
    if (!page) {
      await report(args.item.jobKey, 'Lokal Stagehand kunde inte öppna sida', 'Ingen page efter init.');
      return { attempted: true, submitted: false, reason: 'stagehand_owned_no_page' };
    }

    const cv = await (async () => {
      try {
        const { fetchCvFile } = await import('../index.js');
        return await fetchCvFile(args.item.jobKey, args.item.userId);
      } catch { return null; }
    })();

    if (cv) {
      agentCv = { path: cv.filename };
    }

    const instruction = [
      `You are completing a real job application for "${args.item.title}" at "${args.item.company}".`,
      `Starting URL: ${normalizeApplyUrl(args.item.applyUrl)}`,
      `Provider guess: ${args.provider}. Fallback reason from host worker: ${args.reason}.`,
      '',
      stagehandFactsBlock(args.item),
      '',
      'Goal: Complete the application end-to-end as autonomously as possible: find the real application form, fill all required fields, create/login to candidate accounts when possible, upload the CV when required and available, accept required privacy/terms consent, continue through all steps, and click the final submit/send application button when complete.',
      '',
      'Important rules:',
      '- Use only provided candidate facts for identity/profile fields. Do not invent national ID/personnummer, degrees, licenses, references, work history, BankID, 2FA, email codes, or legal facts.',
      '- It is OK to use conservative standard answers for non-factual workflow fields.',
      '- If CAPTCHA appears and cannot be solved, stop and report captcha_blocked.',
      '- If BankID, 2FA, SMS/email code, or unavailable truthful information is required, stop and report the blocker.',
      '- Do not stop just because one button/path fails. Try visible alternatives.',
      '- After clicking final submit, wait for a thank-you/received/submitted confirmation page or text.',
    ].join('\n');

    const deadline = Date.now() + STAGEHAND_OWNED_DEADLINE_MS;
    const agent = stagehand.agent({
      mode: STAGEHAND_MODE,
      systemPrompt: 'You are an autonomous job application agent. Stay on the employer portal and complete the application flow.',
    });

    const result = await agent.execute({
      page,
      instruction,
      variables: stagehandVariables(args.item),
      maxSteps: STAGEHAND_OWNED_MAX_STEPS,
      toolTimeout: STAGEHAND_OWNED_TOOL_TIMEOUT_MS,
      useSearch: false,
      highlightCursor: false,
    });

    await page.waitForLoadState('networkidle', 8000).catch(() => {});
    await page.waitForTimeout(2000);

    const submitted = await verifySubmittedStagehand(page, normalizeApplyUrl(args.item.applyUrl));
    if (submitted) {
      const ref = page.url();
      await markSubmittedByWorker(args.item, args.provider, args.stageReport, 'SUBMITTED_VERIFIED_LOCAL_STAGEHAND', ref, 'Skickade ansökan (bekräftad via lokal Stagehand)');
      return { attempted: true, submitted: true, clickedSubmit: true };
    }

    const softOk = await softSubmitSuccessStagehand(page);
    if (softOk) {
      const ref = page.url();
      await markSubmittedByWorker(args.item, args.provider, args.stageReport, 'SUBMITTED_SOFT_LOCAL_STAGEHAND', ref, 'Skickade ansökan (formulär konsumerat via lokal Stagehand)');
      return { attempted: true, submitted: true, clickedSubmit: true };
    }

    if (sawSubmitEvidence) {
      await api('/api/worker/unverified-submission', {
        method: 'POST',
        body: JSON.stringify({
          jobKey: args.item.jobKey,
          externalRef: page.url(),
          reason: 'local Stagehand clicked submit but no portal confirmation was detected',
        }),
      }).catch(() => {});
      await reportTask(args.item, 'SUBMIT_UNVERIFIED', 'LOCAL_STAGEHAND_SUBMIT_UNVERIFIED', {
        provider: args.provider,
        stageReport: args.stageReport,
        lastError: 'local Stagehand clicked submit but no portal confirmation was detected',
      });
      return { attempted: true, submitted: false, clickedSubmit: true, reason: 'stagehand_owned_submit_unverified' };
    }

    const stillNeeds = await stagehandPageStillNeedsWork(page);
    const errors = await visibleValidationErrorsStagehand(page);
    const reason = errors.length > 0
      ? `validation_errors: ${errors.slice(0, 3).join(' | ')}`
      : stillNeeds ? 'form_still_has_fields' : 'no_confirmation_detected';
    return { attempted: true, submitted: false, clickedSubmit: sawSubmitEvidence, reason };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (isLlmCapacityError(message)) {
      stagehandGlobalCooldownUntil = Date.now() + llmCapacityCooldownMs(message);
      await saveWorkerState('stagehand:cooldown', stagehandGlobalCooldownUntil).catch(() => {});
      await report(args.item.jobKey, 'Stagehand pausad efter modellkvot', `Agentmotorn pausar till ${new Date(stagehandGlobalCooldownUntil).toISOString()}.`);
    }
    await report(args.item.jobKey, 'Lokal Stagehand-superagent misslyckades', message);
    return { attempted: true, submitted: false, clickedSubmit: sawSubmitEvidence, reason: message };
  } finally {
    await stagehand?.close({ force: true }).catch(() => {});
    await sleep(500);
    await stopStagehandProfileBrowser(profileDir);
    if (agentCv?.path) fs.unlink(agentCv.path, () => {});
  }
}
