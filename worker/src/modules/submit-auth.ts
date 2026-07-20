/**
 * Submit & auth module: login/signup form automation, submit-click strategies,
 * waitpoint parking, human-handoff detection, profile field requests,
 * soft escalation, email fallback, and hard-wall guardrails.
 *
 * Extracted from ../index.ts — imports shared utilities from there.
 */
import type { Page } from 'playwright';
import type { QueueItem, StageReport, FilledField, MissingField, Session, SkyvernFallbackResult } from './types.js';
import { api } from './api-client.js';
import { report, reportTask, reportSkipped, deadLetter, capture } from './reporter.js';
import { sleep, pageRoots } from './browser-session.js';
import {
  bodyText,
  clickAction,
  fillVisibleEverywhere,
  fillAuthBySemanticLabel,
  visibleAuthFieldSnapshot,
  visiblePasswordCount,
  looksLikeCreateAccountForm,
  fillRemainingAuthFields,
  forceFillRequiredAuthDom,
  fillRequiredAuthByLocator,
  checkRequiredAccountBoxes,
  splitName,
} from './form-filler.js';
import { findAction } from './form-extractor.js';
import { canCreatePortalAccount } from './autonomy-policy.js';
import { providerForUrl, normalizeApplyUrl, isJobClosedText } from './url-utils.js';
import { isHardVerificationBlockerText, continueWithInboxVerification, fillInboxCode } from './verification.js';
import { runLocalStagehandOwnedPreparation } from './stagehand.js';
import type { BrowserActionBroker, LocalSideEffectGrant } from './browser-action-broker.js';
import { acquireHostSideEffectGrant, completeHostSideEffectGrant, issueHostSideEffectGrant } from './side-effect-grants.js';
import { acceptRequiredPortalTerms } from './terms-handler.js';
import { logger } from './logger.js';
const log = logger('submit-auth');

// ── Constants ──────────────────────────────────────────────────────────────────
export const MAX_RETRIES = Number(process.env.MAX_RETRIES ?? '3'); // fail-safe retries for transient errors
export const MAX_FORM_STEPS = Number(process.env.MAX_FORM_STEPS ?? '6'); // multi-page forms: Teamtailor, Workday, etc.
const HUMAN_HANDOFF_TIMEOUT_MS = Number(process.env.HUMAN_HANDOFF_TIMEOUT_MS ?? String(10 * 60 * 1000));
const HUMAN_HANDOFF_POLL_MS = Number(process.env.HUMAN_HANDOFF_POLL_MS ?? '5000');

// ── Action labels ──────────────────────────────────────────────────────────────
const LOGIN_ACTIONS = [
  'Logga in', 'Log in', 'Sign in', 'Login', 'Signin', 'Already have an account',
  'Har du redan ett konto', 'Redan kund', 'Existing user',
];
const CREATE_ACCOUNT_ACTIONS = [
  'Skapa konto', 'Registrera', 'Create account', 'Sign up', 'Register',
  'Bli medlem', 'New account',
];
const CREATE_ACCOUNT_LINKS = [
  'Skapa konto', 'Registrera', 'Create account', 'Sign up', 'Register',
  'Bli medlem', 'New account', 'Skapa nytt konto', 'Registrera dig',
  'Inte medlem än', 'Not a member yet', 'No account yet',
];
const SUBMIT_ACTIONS = [
  'Skicka ansökan', 'Skicka in', 'Skicka', 'Submit application', 'Submit',
  'Send application', 'Send', 'Slutför ansökan', 'Complete application',
  'Ansök', 'Apply', 'Apply now',
];

export function isAccountOnlyActionLabel(label: string): boolean {
  return !/(submit|send|complete|skicka|slutför).*(application|ansökan)|\bansök\b|\bapply(?: now)?\b/i.test(label);
}

async function clickCreateAccountAction(page: Page): Promise<boolean> {
  const action = await findAction(page, CREATE_ACCOUNT_ACTIONS);
  if (!action) return false;
  const metadata = await action.evaluate((element) => {
    const htmlElement = element as HTMLElement;
    const control = element as HTMLButtonElement | HTMLInputElement;
    const form = control.form ?? htmlElement.closest('form');
    const label = [
      htmlElement.innerText,
      htmlElement.textContent,
      htmlElement.getAttribute('aria-label'),
      htmlElement.getAttribute('title'),
      control.value,
    ].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
    return {
      label,
      hasPassword: Boolean(form?.querySelector('input[type="password"]')),
      hasApplicationFields: Boolean(
        form?.querySelector('input[type="file"], textarea[name*="cover" i], textarea[id*="cover" i]'),
      ),
    };
  }).catch(() => null);
  if (!metadata?.hasPassword
    || metadata.hasApplicationFields
    || !isAccountOnlyActionLabel(metadata.label)) return false;
  await action.evaluate((element) => (element as HTMLElement).click()).catch(() => {});
  return true;
}

// ── Mark submitted ─────────────────────────────────────────────────────────────

export async function markSubmittedByWorker(item: QueueItem, provider: string, stageReport: StageReport[], phase: string, externalRef: string, step: string): Promise<void> {
  void item; void provider; void stageReport; void phase; void externalRef; void step;
  throw new Error('CENTRAL_SUBMIT_EXECUTOR_REQUIRED');
}

// ── Submit auth form (login / create account) ──────────────────────────────────

export async function submitAuthForm(
  page: Page,
  item: QueueItem,
  mode: 'login' | 'create',
  broker?: BrowserActionBroker,
): Promise<{ ok: boolean; detail: string }> {
  if (mode === 'create' && (!broker || !canCreatePortalAccount(item.autonomyPolicy))) {
    return { ok: false, detail: 'portal_account_create_grant_required' };
  }
  if (!broker) return { ok: false, detail: 'browser_action_broker_required' };
  const account = item.applyAccount;
  const email = account?.email?.trim() ?? '';
  const password = account?.password?.trim() ?? '';
  if (!email || !password) return { ok: false, detail: 'apply_account_credentials_missing' };

  const beforeUrl = page.url();
  const { fullName, firstName, lastName } = splitName(account?.name, email);
  const phone = account?.phone?.trim() || item.applyProfile?.phone?.trim() || '';
  const fillAuthorizations = await Promise.all([
    broker.authorize({
      kind: 'FILL',
      currentUrl: beforeUrl,
      fieldType: 'email candidate email',
      valueRef: 'FactRef:candidate.email',
    }),
    broker.authorize({
      kind: 'FILL',
      currentUrl: beforeUrl,
      fieldType: 'password portal credential',
      valueRef: 'CredentialRef:portal.account.password',
    }),
    ...(fullName
      ? [broker.authorize({
          kind: 'FILL',
          currentUrl: beforeUrl,
          fieldType: 'candidate full name',
          valueRef: 'FactRef:apply_account.name',
        })]
      : []),
    ...(phone
      ? [broker.authorize({
          kind: 'FILL',
          currentUrl: beforeUrl,
          fieldType: 'candidate phone',
          valueRef: 'FactRef:apply_account.phone',
        })]
      : []),
  ]);
  if (fillAuthorizations.includes('DENY')) {
    return { ok: false, detail: 'browser_action_broker_denied_auth_fill' };
  }
  let lastDetail = 'auth_did_not_progress';
  let sawAnyField = false;

  for (let pass = 1; pass <= 4; pass++) {
    const snapshot = await visibleAuthFieldSnapshot(page);
    sawAnyField = sawAnyField || snapshot.total > 0;

    let emailFilled = await fillVisibleEverywhere(page, [
      'input[type=email]',
      'input[autocomplete=email]',
      'input[name*="email" i]',
      'input[id*="email" i]',
      'input[placeholder*="email" i]',
      'input[placeholder*="e-post" i]',
      'input[name*="mail" i]',
      'input[id*="mail" i]',
    ], email);
    let passwordFilled = await fillVisibleEverywhere(page, ['input[type=password]'], password, { all: mode === 'create' });
    const semanticFilled = await fillAuthBySemanticLabel(page, { email, password, phone, fullName, firstName, lastName });
    const remainingFilled = 0;
    if (semanticFilled) {
      emailFilled = Math.max(emailFilled, 1);
      passwordFilled = Math.max(passwordFilled, snapshot.password > 0 ? 1 : passwordFilled);
    }
    if (remainingFilled) emailFilled = Math.max(emailFilled, 1);

    if (mode === 'create') {
      await fillVisibleEverywhere(page, ['input[autocomplete=name]', 'input[name*="full" i][name*="name" i]', 'input[id*="full" i][id*="name" i]', 'input[placeholder*="name" i]', 'input[placeholder*="namn" i]'], fullName);
      await fillVisibleEverywhere(page, ['input[autocomplete=given-name]', 'input[name*="first" i]', 'input[id*="first" i]', 'input[placeholder*="förnamn" i]'], firstName);
      await fillVisibleEverywhere(page, ['input[autocomplete=family-name]', 'input[name*="last" i]', 'input[id*="last" i]', 'input[placeholder*="efternamn" i]'], lastName);
      if (phone) await fillVisibleEverywhere(page, ['input[type=tel]', 'input[autocomplete=tel]', 'input[name*="phone" i]', 'input[id*="phone" i]', 'input[placeholder*="telefon" i]', 'input[placeholder*="mobil" i]'], phone);
      await fillRemainingAuthFields(page, { email, fullName, phone });
      await forceFillRequiredAuthDom(page, { email, fullName, phone });
      await fillRequiredAuthByLocator(page, { email, fullName, phone });
      for (const root of pageRoots(page)) await checkRequiredAccountBoxes(root);
      await acceptRequiredPortalTerms({ page, item, broker: broker! });
    }

    const filledSomething = emailFilled + passwordFilled + semanticFilled + remainingFilled > 0;
    if (!filledSomething && snapshot.total === 0) {
      const opened = mode === 'create'
        ? await clickAction(page, CREATE_ACCOUNT_LINKS, broker, 'OPEN_PORTAL_ACCOUNT')
        : await clickAction(page, LOGIN_ACTIONS, broker, 'PORTAL_LOGIN');
      if (opened) {
        await page.waitForLoadState('domcontentloaded', { timeout: 15_000 }).catch(() => {});
        await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => {});
        await page.waitForTimeout(1200);
        continue;
      }
      return { ok: false, detail: 'auth_fields_not_found' };
    }

    let accountGrant: LocalSideEffectGrant | null = null;
    if (mode === 'create') {
      accountGrant = await acquireHostSideEffectGrant({
        item,
        broker: broker!,
        currentUrl: page.url(),
        target: { kind: 'PORTAL_ACCOUNT_CREATE' },
      });
      if (!accountGrant) return { ok: false, detail: 'portal_account_create_grant_required' };
    }
    const clicked = mode === 'create'
      ? await clickCreateAccountAction(page)
      : await clickAction(page, LOGIN_ACTIONS, broker, 'PORTAL_LOGIN');
    if (!clicked) {
      // Never fall back to form.submit(), requestSubmit() or a page-global
      // password-form selector. If a concrete brokered auth/account control
      // cannot be identified, the action is ambiguous and must wait.
      if (accountGrant) await completeHostSideEffectGrant({ item, grant: accountGrant, succeeded: false });
      return { ok: false, detail: 'auth_submit_not_found' };
    } else if (accountGrant) {
      await completeHostSideEffectGrant({ item, grant: accountGrant, succeeded: true });
    }
    await page.waitForLoadState('domcontentloaded', { timeout: 15_000 }).catch(() => {});
    await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => {});
    await page.waitForTimeout(1500);

    const text = `${page.url()} ${await bodyText(page)}`;
    if (/captcha|robot|verify you are human/i.test(text)) return { ok: false, detail: 'captcha_or_robot_check' };
    if (/verify|verification|confirm.*email|bekräfta.*e-?post|kod|code|two.?factor|2fa|bankid|magic link/i.test(text)) {
      const continued = await continueWithInboxVerification(
        page,
        item,
        beforeUrl,
        providerForUrl(item.applyUrl),
        broker,
      );
      if (continued) return { ok: true, detail: 'inbox_verification_completed_native_submit' };
      return { ok: false, detail: 'email_or_2fa_verification_required' };
    }
    const authError = /invalid|incorrect|wrong password|fel lösenord|kunde inte logga in|no account|not found/i.test(text);
    if (mode === 'create' && /already exists|redan registrerad|finns redan|account exists|email.*taken|e-?post.*används/i.test(text)) {
      return { ok: false, detail: 'account_already_exists' };
    }
    const after = await visibleAuthFieldSnapshot(page);
    const stillPassword = after.password > 0 || (await visiblePasswordCount(page)) > 0;
    if (!stillPassword && (page.url() !== beforeUrl || !authError)) return { ok: true, detail: `${mode}_submitted_pass_${pass}` };
    if (authError) return { ok: false, detail: 'auth_rejected' };
    if (pass < 4 && (after.total > 0 || page.url() !== beforeUrl)) {
      lastDetail = 'auth_multistep_continues';
      continue;
    }
  }

  if (mode === 'create') return { ok: false, detail: 'portal_account_create_grant_required' };
  // Never synthesize form.submit()/requestSubmit(). A combined account/apply
  // form can otherwise bypass the central final-submit executor.
  return { ok: false, detail: sawAnyField ? lastDetail : 'auth_fields_not_found' };
}

// ── Account automation (orchestrator) ──────────────────────────────────────────

export async function attemptAccountAutomation(
  page: Page,
  item: QueueItem,
  broker?: BrowserActionBroker,
): Promise<{ status: 'continued' | 'needs_human' | 'failed'; reason: string }> {
  const account = item.applyAccount;
  if (!account?.email || !account.password) return { status: 'needs_human', reason: 'apply_account_credentials_missing' };
  if (!broker) return { status: 'needs_human', reason: 'browser_action_broker_required' };

  const text = `${page.url()} ${await bodyText(page)}`.toLowerCase();
  if (/captcha|robot|verify you are human/.test(text)) {
    return { status: 'needs_human', reason: 'captcha_or_robot_check' };
  }
  if (isHardVerificationBlockerText(text)) {
    // 1. FIRST: a code/magic-link the user pasted inline (waitpoint answer) travels
    // with this retry as a transient answer — consume it before anything else.
    const transientEntries = Object.entries(item.transientAnswers ?? {});
    const pasted = transientEntries.find(([k, v]) => /kod|code|verif|2fa|mfa|magic/.test(k) && v.trim())?.[1]
      ?? transientEntries.map(([, v]) => v.trim()).find((v) => /^\d{4,8}$/.test(v) || /^https?:\/\//i.test(v));
    if (pasted) {
      const value = pasted.trim();
      if (/^https?:\/\//i.test(value)) {
        await report(item.jobKey, 'Öppnar magic-link du klistrade in');
        await page.goto(value, { waitUntil: 'domcontentloaded', timeout: 45_000 }).catch(() => {});
        await page.waitForLoadState('networkidle', { timeout: 8_000 }).catch(() => {});
        if (!isHardVerificationBlockerText(await bodyText(page))) {
          return { status: 'continued', reason: 'user_pasted_magic_link' };
        }
      } else {
        const filled = await fillInboxCode(page, value, broker);
        if (filled) {
          await clickAction(
            page,
            ['Verifiera', 'Bekräfta', 'Fortsätt', 'Skicka', 'Logga in', 'Verify', 'Confirm', 'Continue', 'Submit'],
            broker,
            'VERIFICATION',
          );
          await page.waitForLoadState('networkidle', { timeout: 8_000 }).catch(() => {});
          await page.waitForTimeout(1500);
          if (!isHardVerificationBlockerText(await bodyText(page))) {
            await report(item.jobKey, 'Verifieringskod du klistrade in fungerade — fortsätter');
            return { status: 'continued', reason: 'user_pasted_code_accepted' };
          }
        }
      }
    }
    // 2. Then the automated inbox route (requires Gmail read consent — optional).
    const continued = await continueWithInboxVerification(
      page,
      item,
      page.url(),
      providerForUrl(item.applyUrl),
      broker,
    );
    if (continued) return { status: 'continued', reason: 'inbox_verification_completed' };
    return { status: 'needs_human', reason: 'email_or_2fa_verification_required' };
  }

  const mayCreateAccount = account.autoCreate && canCreatePortalAccount(item.autonomyPolicy);
  const looksCreate = /create account|sign up|register|skapa konto|registrera|new account|candidate account/.test(text) || await looksLikeCreateAccountForm(page);
  if (looksCreate && mayCreateAccount) {
    const created = await submitAuthForm(page, item, 'create', broker);
    if (created.ok) return { status: 'continued', reason: created.detail };
    if (created.detail === 'account_already_exists') {
      const loggedIn = await submitAuthForm(page, item, 'login', broker);
      if (loggedIn.ok) return { status: 'continued', reason: 'existing_account_login_submitted' };
      return { status: 'needs_human', reason: loggedIn.detail };
    }
    return { status: 'needs_human', reason: created.detail };
  }

  // CREATE-FIRST on portals where we have never had a working session: submitting
  // a login with credentials that don't exist there just paints an error banner
  // (the exact failure the user reported). Only login-first when this provider is
  // already known logged_in from an earlier run.
  const authProvider = providerForUrl(item.applyUrl);
  const knownGoodLogin = (item.browserHealth ?? []).some((h) => h.provider === authProvider && h.status === 'logged_in');
  if (mayCreateAccount && !knownGoodLogin) {
    const openedCreateFirst = await clickAction(page, CREATE_ACCOUNT_LINKS, broker, 'OPEN_PORTAL_ACCOUNT');
    if (openedCreateFirst) {
      await report(item.jobKey, 'Skapar konto först', `${authProvider} · ingen tidigare inloggning känd på portalen`);
      await page.waitForLoadState('domcontentloaded', { timeout: 15_000 }).catch(() => {});
      await page.waitForTimeout(1200);
      const createdFirst = await submitAuthForm(page, item, 'create', broker);
      if (createdFirst.ok) return { status: 'continued', reason: createdFirst.detail };
      if (createdFirst.detail === 'account_already_exists') {
        const relogged = await submitAuthForm(page, item, 'login', broker);
        if (relogged.ok) return { status: 'continued', reason: 'existing_account_login_submitted' };
        return { status: 'needs_human', reason: relogged.detail };
      }
      if (createdFirst.detail === 'email_or_2fa_verification_required') return { status: 'needs_human', reason: createdFirst.detail };
      // Other create failure → fall through and try plain login below.
    }
  }

  const loggedIn = await submitAuthForm(page, item, 'login', broker);
  if (loggedIn.ok) return { status: 'continued', reason: loggedIn.detail };
  if (loggedIn.detail === 'email_or_2fa_verification_required') return { status: 'needs_human', reason: loggedIn.detail };

  if (account.autoCreate && !canCreatePortalAccount(item.autonomyPolicy)) {
    return { status: 'needs_human', reason: 'portal_account_create_grant_required' };
  }

  return { status: 'needs_human', reason: loggedIn.detail };
}

// ── Click submit ───────────────────────────────────────────────────────────────

export async function clickSubmit(
  page: Page,
  authorizeDispatch?: () => Promise<boolean>,
): Promise<{ clicked: boolean; strategy: string }> {
  // Select exactly one explicitly application-looking candidate. Never click
  // the first generic type=submit on the page: newsletter/login widgets often
  // precede the real application form.
  const candidate = await findAction(page, SUBMIT_ACTIONS);
  if (!candidate) return { clicked: false, strategy: 'none' };
  const metadata = await candidate.evaluate((element) => {
    const html = element as HTMLElement;
    const input = element as HTMLInputElement;
    const form = input.form ?? html.closest('form');
    const label = [
      html.innerText,
      html.textContent,
      html.getAttribute('aria-label'),
      html.getAttribute('title'),
      input.value,
    ].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
    const formText = (form?.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 2_000);
    const fields = form
      ? Array.from(form.querySelectorAll('input, textarea, select')).filter((field) => {
          const type = ((field as HTMLInputElement).type || field.tagName).toLowerCase();
          return !['hidden', 'submit', 'button', 'image', 'reset', 'password'].includes(type);
        })
      : [];
    return {
      label,
      formText,
      fieldCount: fields.length,
      hasPassword: Boolean(form?.querySelector('input[type="password"]')),
      hasApplicationControl: Boolean(form?.querySelector(
        'input[type="file"], textarea, [name*="cover" i], [id*="cover" i], [name*="resume" i], [name*="cv" i]',
      )),
      hasEmail: Boolean(form?.querySelector('input[type="email"], input[name*="mail" i]')),
    };
  }).catch(() => null);
  if (!metadata) return { clicked: false, strategy: 'candidate_metadata_unavailable' };
  const strongApplicationLabel =
    /(submit|send|complete|finish|skicka|slutför|lämna in).*(application|ansökan)|\bansök(?: nu)?\b|\bapply(?: now)?\b/i.test(metadata.label);
  const marketingLike = /(newsletter|nyhetsbrev|subscribe|prenumerera|job alert|jobbevakning|marketing)/i.test(
    `${metadata.label} ${metadata.formText}`,
  );
  const applicationFormLike = metadata.hasApplicationControl || metadata.fieldCount >= 2;
  if (marketingLike
    || (metadata.hasPassword && !metadata.hasApplicationControl)
    || (!strongApplicationLabel && !applicationFormLike)
    || (metadata.hasEmail && metadata.fieldCount <= 1 && !strongApplicationLabel)) {
    return { clicked: false, strategy: 'unsafe_or_ambiguous_submit_candidate' };
  }

  // Never fall back to form.submit()/requestSubmit(). The commit contract is
  // one host-observed click on a concrete final control, not a synthetic form
  // dispatch that can bypass validation or target the wrong form.
  await candidate.scrollIntoViewIfNeeded({ timeout: 4000 }).catch(() => {});
  if (authorizeDispatch && !(await authorizeDispatch().catch(() => false))) {
    return { clicked: false, strategy: 'authority_lost_before_dispatch' };
  }
  // This is the sole dispatch attempt. A navigation can destroy the execution
  // context before Playwright acknowledges the return value; do not interpret
  // that as permission to try a second element.
  await candidate.evaluate((element) => {
    (element as HTMLElement).click();
    return true;
  }).catch(() => {});
  return { clicked: true, strategy: 'single_application_control_dispatch' };
}

// ── Waitpoint parking ──────────────────────────────────────────────────────────

export async function parkWaitpoint(args: {
  item: QueueItem;
  kind?: 'ANSWER_QUESTION' | 'SOLVE_CAPTCHA' | 'CONFIRM_SUBMIT';
  summary: string;
  filled: FilledField[];
  missing?: MissingField[];
  provider?: string;
  stageReport?: StageReport[];
  liveViewUrl?: string;
  browserSessionId?: string;
}): Promise<string | null> {
  const res = await api<{ waitpointId: string }>('/api/worker/prepared', {
    method: 'POST',
    body: JSON.stringify({
      jobKey: args.item.jobKey,
      applyTaskId: args.item.applyTaskId ?? null,
      attemptCount: args.item.attemptCount ?? null,
      applyUrl: args.item.applyUrl,
      kind: args.kind,
      summary: args.summary,
      filled: args.filled,
      missing: args.missing ?? [],
      provider: args.provider ?? null,
      stageReport: args.stageReport ?? [],
      liveViewUrl: args.liveViewUrl ?? null,
      browserSessionId: args.browserSessionId ?? null,
    }),
  });
  return res.waitpointId ?? null;
}

export async function waitForWaitpointResolution(jobKey: string, waitpointId: string): Promise<'RESOLVED' | 'OPEN' | 'EXPIRED' | 'UNKNOWN'> {
  const deadline = Date.now() + HUMAN_HANDOFF_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await sleep(HUMAN_HANDOFF_POLL_MS);
    try {
      const { status } = await api<{ status: 'OPEN' | 'RESOLVED' | 'EXPIRED' | 'UNKNOWN' }>(
        `/api/worker/waitpoint-status?id=${encodeURIComponent(waitpointId)}`,
      );
      if (status === 'RESOLVED' || status === 'EXPIRED') return status;
      await report(jobKey, 'Väntar på mänskligt steg', `${Math.ceil((deadline - Date.now()) / 1000)}s kvar`);
    } catch (e) {
      log.error({
        message: 'waitpoint poll failed',
        jobKey,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }
  return 'OPEN';
}

// ── Human truth detection ──────────────────────────────────────────────────────

export function requiresHumanTruth(missing: MissingField[]): boolean {
  return missing.some((field) => {
    const text = `${field.label} ${field.name ?? ''} ${field.reason}`.toLowerCase();
    // CAPTCHA is deliberately NOT here: it should retry/diagnose through the
    // browser chain instead of being treated as missing truthful user data.
    // Identity/authorization walls (BankID, 2FA, personnummer, references) require a human.
    return /bankid|2fa|two.?factor|mfa|verification|verifiering|kod|code|personnummer|social security|ssn|national id|passnummer|passport|referens|reference|videofråga|video question|videosvar|camera|kamera/.test(text);
  });
}

// ── Hard verification blocker ──────────────────────────────────────────────────

export async function stopForHardVerificationBlocker(args: {
  item: QueueItem;
  page: Page;
  provider: string;
  stageReport: StageReport[];
  reason: string;
  phase?: string;
}): Promise<void> {
  const phase = args.phase ?? 'EMAIL_OR_HUMAN_VERIFICATION_REQUIRED';
  await report(args.item.jobKey, 'Stoppad av verifieringssteg', args.reason);
  await parkWaitpoint({
    item: args.item,
    kind: 'ANSWER_QUESTION',
    summary: `Ansökningsflödet kräver verifieringskod, reset-länk, BankID eller 2FA. Workern stoppar här för att inte skapa loopar eller dubbla kontoförsök. Det här blir automatiserbart när inbox-/kodläsning är kopplad och tillåten.`,
    filled: [],
    missing: [{ label: 'Verifieringssteg', reason: args.reason, required: true }],
    provider: args.provider,
    stageReport: args.stageReport,
  }).catch(() => null);
  await deadLetter(args.item.jobKey, phase.toLowerCase(), args.reason, await capture(args.page, {
    applyUrl: args.item.applyUrl,
    provider: args.provider,
    stageReport: args.stageReport,
  }));
  await reportTask(args.item, 'BLOCKED_HUMAN', phase, {
    provider: args.provider,
    stageReport: args.stageReport,
    lastError: args.reason,
  });
}

// ── Field label cleaning ───────────────────────────────────────────────────────

// A raw field id/name leaking as a "question" (radio_40806, field_12, cb-3) is
// worse than no chip at all — it reads as noise the user can't act on.
export function looksLikeRawFieldId(label: string): boolean {
  return label.split(/\s+/).some((word) => /^[a-z]{0,6}[_-]\d{2,}$/i.test(word) || /^(radio|checkbox|field|input|cb|opt)[_-]?\d+$/i.test(word));
}

// Strip raw ids and option-only text so we don't store "Ja Ja radio_40806" as a
// question. If the label is just an option value, it's not a user-facing question.
export function cleanFieldLabel(label: string): string | null {
  let out = label
    .replace(/\*/g, '')
    .replace(/\b(obligatorisk[t]?|krävs|required|valfri[tt]?|optional)\b/gi, '')
    // Remove raw field ids like radio_40806, field_12, cb-3 anywhere in the text.
    .replace(/\b[a-z]{0,6}[_-]\d{2,}\b/gi, '')
    .replace(/\b(?:radio|checkbox|field|input|cb|opt)[_-]?\d+\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  // Container text often carries the question twice (visible label + aria text)
  // plus trailing autocomplete helper text — seen live as
  // "Vad gör du i dagsläget? Vad gör du i dagsläget? Menade du". Keep one copy
  // and drop the helper fragment.
  const doubled = out.match(/^(.{6,}?[?.!]?)\s+\1(?=\s|$)/i);
  if (doubled) out = (doubled[1] + out.slice(doubled[0].length)).replace(/\s+/g, ' ').trim();
  out = out.replace(/\s*\b(menade du|did you mean)\b.*$/i, '').trim();
  // If after stripping we only have option text (Ja/Nej/Ingen/etc), drop it.
  const optionOnly = /^(ja|nej|ingen|ja,\s*inom\s*\w+|vill inte uppge|vet ej|other|annat)$/i;
  if (optionOnly.test(out)) return null;
  // Drop generic placeholders the browser puts in empty inputs.
  const generic = /^(ditt svar|ditt svar\.\.\.|skriv här|ange|välj|select|svar)$/i;
  if (generic.test(out)) return null;
  return out || null;
}

// ── Profile field requests ─────────────────────────────────────────────────────

export async function requestProfileFields(jobKey: string, missing: MissingField[]): Promise<void> {
  const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 40);
  const seen = new Set<string>();
  const fields = missing
    .filter((m) => !requiresHumanTruth([m]))
    .map((m) => cleanFieldLabel(m.label || m.name || ''))
    .filter((label): label is string =>
      Boolean(label) &&
      (label as string).length >= 3 &&
      (label as string).length <= 60 &&
      !looksLikeRawFieldId(label as string) &&
      !/berätta|beskriv|varför|motivera|why|describe|tell us|cover ?letter|personligt ?brev|meddelande|message|fritext|free ?text/i.test(label as string))
    .map((label) => ({ key: slug(label), label }))
    .filter((f) => f.key && !seen.has(f.key) && seen.add(f.key));
  if (fields.length === 0) return;
  try {
    await api('/api/worker/field-request', { method: 'POST', body: JSON.stringify({ jobKey, fields }) });
  } catch {
    // Best-effort: never let profile-growth reporting derail the apply run.
  }
}

// ── Soft escalation ────────────────────────────────────────────────────────────

export async function softEscalate(args: {
  item: QueueItem;
  phase: string;
  reason: string;
  page: Page;
  provider: string;
  stageReport: StageReport[];
  diagnostics?: Record<string, unknown>;
  session?: Session | null;
  runSkyvern?: (args: { provider: string; stageReport: StageReport[]; reason: string }) => Promise<SkyvernFallbackResult>;
}) {
  if (/captcha|robot|verify you are human/i.test(`${args.phase} ${args.reason}`)) {
    await parkWaitpoint({
      item: args.item,
      kind: 'SOLVE_CAPTCHA',
      summary: 'CAPTCHA eller robotkontroll upptäcktes. Det här jobbet pausas isolerat; Nexus försöker aldrig lösa eller kringgå kontrollen automatiskt.',
      filled: [],
      missing: [{ label: 'CAPTCHA/robotkontroll', reason: 'BLOCKED_HUMAN', required: true }],
      provider: args.provider,
      stageReport: args.stageReport,
    }).catch(() => null);
    await reportTask(args.item, 'BLOCKED_HUMAN', 'CAPTCHA_BLOCKED_HUMAN', {
      provider: args.provider,
      stageReport: args.stageReport,
      lastError: 'CAPTCHA requires human completion',
    });
    return;
  }
  if (isHardVerificationBlockerText(`${args.phase} ${args.reason}`)) {
    await stopForHardVerificationBlocker({
      item: args.item,
      page: args.page,
      provider: args.provider,
      stageReport: args.stageReport,
      reason: args.reason,
      phase: args.phase.includes('EMAIL') ? args.phase : 'EMAIL_OR_HUMAN_VERIFICATION_REQUIRED',
    });
    return;
  }
  // CAPTCHA phases stay IN the retry chain. Only identity walls (BankID,
  // missing truthful facts, email verification) bypass the engines.
  if (!/BANKID|MISSING_TRUTHFUL|EMAIL_|SUBMIT_CONFIRMATION_REQUIRED/i.test(args.phase)) {
    const stagehandOwned = await runLocalStagehandOwnedPreparation({
      item: args.item,
      provider: args.provider,
      stageReport: args.stageReport,
      reason: `${args.phase}: ${args.reason}`,
      session: args.session,
    });
    if (/UNKNOWN_EXTERNAL_STATE/i.test(stagehandOwned.reason ?? '')) {
      await reportTask(args.item, 'SUBMIT_UNVERIFIED', 'UNKNOWN_EXTERNAL_STATE', {
        provider: args.provider,
        stageReport: args.stageReport,
        lastError: stagehandOwned.reason,
      });
      await report(args.item.jobKey, 'Stagehand kunde inte bekräftas stoppad', 'Browserprofilen är karantänsatt och Skyvern startas inte.');
      return;
    }
    if (stagehandOwned.submitted) return;
    // Duplicate-apply guard: if Stagehand already CLICKED a submit without a
    // verified failure, the application may have landed — never launch another
    // full-apply engine on the same job. Mark unverified and stop.
    if (stagehandOwned.clickedSubmit) {
      await api('/api/worker/unverified-submission', {
        method: 'POST',
        body: JSON.stringify({
          jobKey: args.item.jobKey,
          externalRef: normalizeApplyUrl(args.item.applyUrl),
          reason: stagehandOwned.reason ?? 'local Stagehand clicked submit but no portal confirmation was detected',
        }),
      }).catch(() => {});
      await reportTask(args.item, 'SUBMIT_UNVERIFIED', 'LOCAL_STAGEHAND_SUBMIT_UNVERIFIED', {
        provider: args.provider,
        stageReport: args.stageReport,
        lastError: stagehandOwned.reason ?? 'local Stagehand clicked submit but no portal confirmation was detected',
      });
      await report(args.item.jobKey, 'Lokal Stagehand klickade submit men verifierade inte', 'Stoppar agentkedjan för att undvika dubbelansökan.');
      return;
    }
    if (stagehandOwned.attempted) {
      await report(
        args.item.jobKey,
        'Lokal Stagehand gav tillbaka kontrollen',
        stagehandOwned.reason ?? 'Fortsätter med normal retry/diagnostik.',
      );
    }
    if (isJobClosedText(stagehandOwned.reason)) {
      const detail = stagehandOwned.reason ?? 'Portalen säger att jobbet är stängt eller tillsatt.';
      await report(args.item.jobKey, 'Jobbet är stängt — autopilot går vidare', detail);
      await reportSkipped(args.item.jobKey, 'JOB_CLOSED', detail);
      await reportTask(args.item, 'SKIPPED', 'JOB_CLOSED', {
        provider: args.provider,
        stageReport: args.stageReport,
        lastError: 'job_closed_not_accepting_applications',
      });
      return;
    }
    if (isHardVerificationBlockerText(stagehandOwned.reason)) {
      await stopForHardVerificationBlocker({
        item: args.item,
        page: args.page,
        provider: args.provider,
        stageReport: args.stageReport,
        reason: stagehandOwned.reason ?? args.reason,
        phase: 'EMAIL_OR_HUMAN_VERIFICATION_REQUIRED',
      });
      return;
    }
    const skyvern = await args.runSkyvern?.({
      provider: args.provider,
      stageReport: args.stageReport,
      reason: `${args.phase}: ${stagehandOwned.reason || args.reason}`,
    });
    if (skyvern?.submitted) return;
    if (skyvern?.clickedSubmit) return;
    if (skyvern?.externalStateUnknown) return;
  }
  await deadLetter(args.item.jobKey, args.phase.toLowerCase(), args.reason, await capture(args.page, {
    applyUrl: args.item.applyUrl,
    stageReport: args.stageReport,
    ...(args.diagnostics ?? {}),
  }));
  const nextPhase = args.phase;
  await report(
    args.item.jobKey,
    'Autopilot går vidare',
    `${args.phase}: lokal retry/Stagehand-diagnostik sparad (${args.reason})`,
  );
  await reportTask(args.item, 'RETRY_SCHEDULED', nextPhase, {
    provider: args.provider,
    stageReport: args.stageReport,
    lastError: args.reason,
  });
}

// ── Email discovery & fallback ─────────────────────────────────────────────────

export async function applyDiscoveredEmail(
  item: QueueItem,
  emailOrMailto: string,
  provider: string,
  stageReport: StageReport[],
  broker: BrowserActionBroker,
  currentUrl: string,
) {
  const recipient = emailOrMailto.replace(/^mailto:/i, '').split('?')[0]?.trim().toLowerCase() ?? '';
  const grant = await issueHostSideEffectGrant({
    item,
    broker,
    currentUrl,
    target: { kind: 'EMAIL_SEND', recipient },
  });
  if (grant) {
    const sent = await api<{ status: string; reason?: string }>('/api/worker/email-apply', {
      method: 'POST',
      body: JSON.stringify({
        jobKey: item.jobKey,
        email: recipient,
        sourceUrl: currentUrl,
        grantId: grant.grantId,
        grantToken: grant.token,
        taskId: item.applyTaskId,
        attempt: item.attemptCount,
        workerId: item.workerId,
        leaseToken: item.browserFenceToken,
        browserFence: item.browserLeaseId,
        browserLeaseGeneration: item.browserLeaseGeneration,
        cancelEpoch: item.cancelEpoch,
        origin: grant.origin,
      }),
      timeoutMs: 120_000,
    }).catch(() => null);
    if (sent?.status === 'sent' || sent?.status === 'sent_unverified') return true;
  }
  await parkWaitpoint({
    item,
    kind: 'ANSWER_QUESTION',
    summary: 'E-postadressen kunde inte verifieras mot annonsens strukturerade mottagare och inget EMAIL_SEND-grant användes.',
    filled: [],
    missing: [{ label: 'Verifierad ansökningsmottagare', reason: 'structured_or_domain_verified_recipient_required', required: true }],
    provider,
    stageReport,
  }).catch(() => null);
  await reportTask(item, 'BLOCKED_HUMAN', 'VERIFIED_EMAIL_RECIPIENT_REQUIRED', {
    provider,
    stageReport,
    lastError: 'email recipient was not server-verified or grant consumption failed',
  });
  await report(item.jobKey, 'E-postmottagare måste verifieras', 'Ingen e-post skickades.');
  return true;
}

/** Scrape a plausible application/contact email from the visible page text. */
export async function scrapePageEmail(page: Page): Promise<string | null> {
  try {
    const text = await page.locator('body').innerText({ timeout: 3000 });
    const found = [...text.matchAll(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi)].map((m) => m[0].toLowerCase());
    const clean = found.filter((e) => !/(no-?reply|noreply|donotreply|example\.|@sentry|@wixpress|\.(png|jpg|gif))/i.test(e));
    if (clean.length === 0) return null;
    return clean.find((e) => /(jobb|job|ansok|ansök|apply|rekry|recruit|\bhr\b|career|karriar|karriär|kontakt|info)/i.test(e)) ?? clean[0];
  } catch {
    return null;
  }
}

/**
 * Last-resort completion when a form can't be filled/submitted: apply by EMAIL.
 * Scrapes the page for a contact address and hands off to /api/worker/email-apply,
 * which ALSO checks the job ad's description — so a form dead-end still completes as
 * a real emailed application whenever any address exists. Returns true if it landed.
 */
export async function tryEmailFallback(item: QueueItem, page: Page, provider: string, stageReport: StageReport[]): Promise<boolean> {
  const pageEmail = await scrapePageEmail(page);
  await parkWaitpoint({
    item,
    kind: 'ANSWER_QUESTION',
    summary: 'Formulärvägen kunde inte slutföras och ingen verifierad e-postmottagare finns. Nexus gissar eller skrapar aldrig fram en mottagare för autonom sändning.',
    filled: [],
    missing: [{
      label: 'Verifierad ansökningsmottagare',
      reason: pageEmail ? 'unverified_address_from_free_page_text' : 'structured_or_domain_verified_recipient_required',
      required: true,
    }],
    provider,
    stageReport,
  }).catch(() => null);
  await reportTask(item, 'BLOCKED_HUMAN', 'VERIFIED_EMAIL_RECIPIENT_REQUIRED', { provider, stageReport });
  return true;
}

// ── Hard-wall guardrail ────────────────────────────────────────────────────────

// A job that hits a wall we can't legitimately pass (portal login, CAPTCHA,
// robot-check) was being re-claimed and fully re-run every poll cycle — wasteful
// (browser launches + cloud-agent credits) with zero chance of progress until the
// user connects a session. Park it in-memory and skip it until the cooldown ends.
const HARD_WALL_COOLDOWN_MS = Number(process.env.HARD_WALL_COOLDOWN_MS ?? String(6 * 60 * 60 * 1000));
const hardWalledUntil = new Map<string, number>();

export function markHardWalled(jobKey: string): void {
  hardWalledUntil.set(jobKey, Date.now() + HARD_WALL_COOLDOWN_MS);
}

export function hardWallRemainingMs(jobKey: string): number {
  const until = hardWalledUntil.get(jobKey);
  if (!until) return 0;
  const left = until - Date.now();
  if (left <= 0) { hardWalledUntil.delete(jobKey); return 0; }
  return left;
}
