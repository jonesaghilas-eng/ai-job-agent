/**
 * Verification module: inbox code/magic-link retrieval, submit verification,
 * validation error detection, and form-answer snapshots.
 *
 * Extracted from ../index.ts — imports shared utilities from there.
 */
import type { Page, Response } from 'playwright';
import { createHash } from 'node:crypto';
import type { QueueItem } from './types.js';
import { api } from './api-client.js';
import { report } from './reporter.js';
import { sleep, pageRoots } from './browser-session.js';
import { bodyText, clickAction, fillVisibleEverywhere } from './form-filler.js';
import { findAction } from './form-extractor.js';
import type { BrowserActionBroker } from './browser-action-broker.js';

// ── Constants ──────────────────────────────────────────────────────────────────
const INBOX_VERIFICATION_TIMEOUT_MS = Number(process.env.INBOX_VERIFICATION_TIMEOUT_MS ?? String(90 * 1000));
const INBOX_VERIFICATION_POLL_MS = Number(process.env.INBOX_VERIFICATION_POLL_MS ?? '7000');

// ── Hard verification blocker detection ───────────────────────────────────────

export function isHardVerificationBlockerText(value: string | null | undefined): boolean {
  const text = String(value ?? '').toLowerCase();
  // CAPTCHA is intentionally NOT here: CAPTCHA-like pages retry/diagnose through
  // the browser chain. This hard stop is for account/email verification flows
  // that require inbox/SMS/BankID continuation.
  // NOTE: "glömt lösenord"/"forgot password"/"password reset" are DELIBERATELY not
  // matched — they are a link present on virtually every login page, so matching
  // them flagged ordinary logins as a 2FA wall and parked jobs forever ("waiting
  // for verification for no reason"). Only match ACTIVE verification signals.
  return /bankid|two.?factor|\b2fa\b|\bmfa\b|verification code|verifieringskod|email code|sms code|e-?postkod|sms-kod|bekräftelsekod|engångskod|one[-\s]?time code|\botp\b|magic link|skicka kod|send code|enter (the )?code|ange (koden|verifieringskod)/.test(text);
}

// ── Types ──────────────────────────────────────────────────────────────────────
type InboxVerification =
  | { found: false; reason?: string; detail?: string }
  | {
      found: true;
      kind: 'code' | 'magic_link';
      code?: string;
      magicLink?: string;
      subject?: string;
      from?: string;
      messageId?: string;
    };

// ── Inbox verification ─────────────────────────────────────────────────────────

async function fetchInboxVerification(item: QueueItem, provider: string): Promise<InboxVerification> {
  const res = await api<{ verification: InboxVerification }>('/api/worker/inbox-verification', {
    method: 'POST',
    body: JSON.stringify({
      jobKey: item.jobKey,
      provider,
      applyUrl: item.applyUrl,
      expectedEmail: item.applyAccount?.email ?? null,
      createdAfter: item.verificationStartedAt ?? null,
    }),
  });
  return res.verification;
}

async function fillSplitCodeInputs(page: Page, code: string): Promise<boolean> {
  const digits = code.trim().split('');
  if (digits.length < 4) return false;
  for (const root of pageRoots(page)) {
    const ok = await root.evaluate((value) => {
      const visible = (el: Element) => {
        const rect = el.getBoundingClientRect();
        const style = window.getComputedStyle(el);
        return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none' && !(el as HTMLInputElement).disabled;
      };
      const inputs = Array.from(document.querySelectorAll('input'))
        .filter((el) => {
          const input = el as HTMLInputElement;
          const type = (input.type || 'text').toLowerCase();
          if (!['text', 'tel', 'number', ''].includes(type)) return false;
          if (!visible(input)) return false;
          const label = `${input.name} ${input.id} ${input.placeholder} ${input.autocomplete}`.toLowerCase();
          return input.maxLength <= 1 || /otp|code|kod|token|verification|bekräft/.test(label);
        }) as HTMLInputElement[];
      const oneChar = inputs.filter((input) => input.maxLength === 1 || input.clientWidth < 80);
      if (oneChar.length < value.length || value.length < 4) return false;
      oneChar.slice(0, value.length).forEach((input, idx) => {
        input.focus();
        input.value = value[idx] ?? '';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
      });
      return true;
    }, digits).catch(() => false);
    if (ok) return true;
  }
  return false;
}

export async function fillInboxCode(
  page: Page,
  code: string,
  broker: BrowserActionBroker,
): Promise<boolean> {
  const authorization = await broker.authorize({
    kind: 'FILL',
    currentUrl: page.url(),
    fieldType: 'otp verification code',
    valueRef: 'FactRef:task.transient.verification_code',
  });
  if (authorization !== 'HOST_HANDLED') return false;
  const filled = await fillVisibleEverywhere(page, [
    'input[autocomplete="one-time-code"]',
    'input[name*="code" i]',
    'input[id*="code" i]',
    'input[placeholder*="code" i]',
    'input[name*="kod" i]',
    'input[id*="kod" i]',
    'input[placeholder*="kod" i]',
    'input[name*="token" i]',
    'input[id*="token" i]',
    'input[type="tel"]',
  ], code);
  if (filled > 0) return true;
  return await fillSplitCodeInputs(page, code);
}

export async function continueWithInboxVerification(
  page: Page,
  item: QueueItem,
  beforeUrl: string,
  provider: string,
  broker: BrowserActionBroker,
): Promise<boolean> {
  const deadline = Date.now() + INBOX_VERIFICATION_TIMEOUT_MS;
  let lastReason = 'no_code_yet';
  // ONE event at start — the per-poll countdown ("7s kvar", "15s kvar", …) flooded
  // the activity feed with a line every cycle.
  await report(item.jobKey, 'Söker verifieringskod i Gmail', `väntar upp till ${Math.round(INBOX_VERIFICATION_TIMEOUT_MS / 1000)}s`);
  while (Date.now() < deadline) {
    const verification = await fetchInboxVerification(item, provider).catch((error) => ({
      found: false as const,
      reason: error instanceof Error ? error.message : String(error),
    }));
    if (verification.found && verification.kind === 'magic_link' && verification.magicLink) {
      await report(item.jobKey, 'Öppnar magic-link från Gmail', verification.subject ?? verification.from ?? 'inbox');
      await page.goto(verification.magicLink, { waitUntil: 'domcontentloaded', timeout: 45_000 }).catch(() => {});
      await page.waitForLoadState('networkidle', { timeout: 8_000 }).catch(() => {});
      await page.waitForTimeout(1500);
      return page.url() !== beforeUrl || !isHardVerificationBlockerText(await bodyText(page));
    }
    if (verification.found && verification.kind === 'code' && verification.code) {
      await report(item.jobKey, 'Fyller verifieringskod från Gmail', verification.subject ?? verification.from ?? 'inbox');
      const filled = await fillInboxCode(page, verification.code, broker);
      if (!filled) {
        lastReason = 'code_found_but_field_not_found';
      } else {
        await clickAction(
          page,
          ['Verifiera', 'Bekräfta', 'Fortsätt', 'Skicka', 'Logga in', 'Verify', 'Confirm', 'Continue', 'Submit'],
          broker,
          'VERIFICATION',
        );
        await page.waitForLoadState('domcontentloaded', { timeout: 15_000 }).catch(() => {});
        await page.waitForLoadState('networkidle', { timeout: 8_000 }).catch(() => {});
        await page.waitForTimeout(1500);
        const text = await bodyText(page);
        if (page.url() !== beforeUrl || !isHardVerificationBlockerText(text)) return true;
        lastReason = 'code_filled_but_verification_still_visible';
      }
    } else if (!verification.found) {
      lastReason = verification.reason ?? 'no_code_yet';
    }
    await sleep(INBOX_VERIFICATION_POLL_MS);
  }
  await report(item.jobKey, 'Ingen användbar verifieringskod hittades', lastReason);
  return false;
}

// ── Submit verification ────────────────────────────────────────────────────────

export type SubmissionEvidenceStrength = 'STRONG' | 'MEDIUM' | 'WEAK';

export interface HostSubmissionEvidence {
  strength: SubmissionEvidenceStrength;
  source: 'HOST_DOM' | 'HOST_NETWORK' | 'PORTAL_APPLICATION_LIST';
  type: 'SUBMISSION_RECEIPT' | 'THANK_YOU_PAGE' | 'GENERAL_TEXT' | 'CONFIRMATION_URL' | 'PORTAL_APPLICATION_ID' | 'SUBMISSION_RESPONSE';
  hash: string;
  correlationKey: string;
  observedAt: string;
}

function evidenceHash(value: string): string {
  return createHash('sha256').update(value.replace(/\s+/g, ' ').trim()).digest('hex');
}

function evidence(
  strength: SubmissionEvidenceStrength,
  source: HostSubmissionEvidence['source'],
  type: HostSubmissionEvidence['type'],
  value: string,
  correlationKey: string,
): HostSubmissionEvidence {
  return { strength, source, type, hash: evidenceHash(value), correlationKey, observedAt: new Date().toISOString() };
}

export function hasQualifiedSubmissionEvidence(items: HostSubmissionEvidence[]): boolean {
  if (items.some((item) => item.strength === 'STRONG'
    && ((item.source === 'HOST_NETWORK' && item.type === 'SUBMISSION_RECEIPT')
      || (item.source === 'PORTAL_APPLICATION_LIST' && item.type === 'PORTAL_APPLICATION_ID')))) return true;
  const medium = items.filter((item) => item.strength === 'MEDIUM');
  const independent = new Set(medium.map((item) => item.source));
  return independent.size >= 2;
}

function findProviderReference(value: unknown, depth = 0): string | null {
  if (depth > 5 || value === null || value === undefined) return null;
  if (Array.isArray(value)) {
    for (const entry of value.slice(0, 50)) {
      const found = findProviderReference(entry, depth + 1);
      if (found) return found;
    }
    return null;
  }
  if (typeof value !== 'object') return null;
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (/(application|submission|confirmation|receipt|reference)[_-]?(id|number|ref|code)?$/i.test(key)) {
      const candidate = String(entry ?? '').trim();
      if (/^[A-Z0-9][A-Z0-9_-]{5,127}$/i.test(candidate)) return candidate;
    }
    const nested = findProviderReference(entry, depth + 1);
    if (nested) return nested;
  }
  return null;
}

/** Begin host-side network observation immediately before the single submit click. */
export function observeSubmissionNetworkEvidence(page: Page, jobKey: string): { stop: () => Promise<HostSubmissionEvidence[]> } {
  const pending = new Set<Promise<void>>();
  const found = new Map<string, HostSubmissionEvidence>();
  const onResponse = (response: Response) => {
    const request = response.request();
    if (request.method() === 'GET' || response.status() < 200 || response.status() >= 300) return;
    if (!/(apply|application|submit|candidate|recruit|career|job)/i.test(response.url())) return;
    const contentType = response.headers()['content-type'] ?? '';
    if (!/json/i.test(contentType)) return;
    const work = response.json().then((body: unknown) => {
      const reference = findProviderReference(body);
      if (reference) {
        const item = evidence('STRONG', 'HOST_NETWORK', 'SUBMISSION_RECEIPT', `${response.url()}:${reference}`, evidenceHash(jobKey));
        found.set(`${item.source}:${item.type}:${item.hash}`, item);
        return;
      }
      const compact = JSON.stringify(body).slice(0, 20_000);
      if (/"(?:success|submitted|received|complete|status)"\s*:\s*(?:true|"(?:success|submitted|received|complete|completed)")/i.test(compact)) {
        const item = evidence('MEDIUM', 'HOST_NETWORK', 'SUBMISSION_RESPONSE', `${response.url()}:${compact}`, evidenceHash(jobKey));
        found.set(`${item.source}:${item.type}:${item.hash}`, item);
      }
    }).catch(() => {});
    pending.add(work);
    void work.finally(() => pending.delete(work));
  };
  page.on('response', onResponse);
  return {
    stop: async () => {
      page.off('response', onResponse);
      await Promise.allSettled([...pending]);
      return [...found.values()];
    },
  };
}

/**
 * Collect host-observed evidence without trusting model output. Generic success
 * copy and URL changes remain weak; they can never verify a submission alone.
 */
export async function collectHostSubmissionEvidence(
  page: Page,
  beforeUrl: string,
  jobTitle = '',
  jobKey = jobTitle,
): Promise<HostSubmissionEvidence[]> {
  const deadline = Date.now() + 15_000;
  const found = new Map<string, HostSubmissionEvidence>();
  const titleNeedle = jobTitle.replace(/\s+/g, ' ').trim().toLowerCase().slice(0, 32);
  while (Date.now() < deadline) {
    const url = page.url();
    if (url !== beforeUrl && /thank|tack\b|success|received|confirmation|submitted/i.test(url)) {
      const item = evidence('WEAK', 'HOST_DOM', 'CONFIRMATION_URL', url, 'navigation');
      found.set(`${item.source}:${item.type}:${item.hash}`, item);
    }
    let text = '';
    try { text = await page.locator('body').innerText({ timeout: 3000 }); } catch { /* ignore */ }
    const normalized = text.replace(/\s+/g, ' ').trim();
    const success = /(tack för din ansökan|tack för att du ansökte|tack.*vi (har )?(tagit emot|mottagit)|ansökan (har )?(skickats|mottagits|registrerats|tagits emot)|din ansökan är (skickad|mottagen|registrerad)|vi har (tagit emot|mottagit) din ansökan|thank you for (your )?appl|thanks for applying|application (was )?(received|submitted|sent|complete)|your application has been|we('|’)ve received your application|we have received your application)/i;
    const successMatch = normalized.match(success);
    if (successMatch) {
      const reference = normalized.match(/(?:application|ansökan|confirmation|bekräftelse|reference|referens|receipt|kvitto)(?:\s+(?:number|nummer|id|nr))?\s*[:#-]?\s*([A-Z0-9][A-Z0-9_-]{5,})/i);
      if (reference?.[1]) {
        const item = evidence('MEDIUM', 'HOST_DOM', 'THANK_YOU_PAGE', `${successMatch[0]}:${reference[1]}`, evidenceHash(jobKey));
        found.set(`${item.source}:${item.type}:${item.hash}`, item);
      } else if (titleNeedle.length >= 6 && normalized.toLowerCase().includes(titleNeedle)) {
        const item = evidence('MEDIUM', 'HOST_DOM', 'THANK_YOU_PAGE', `${successMatch[0]}:${titleNeedle}`, evidenceHash(jobKey));
        found.set(`${item.source}:${item.type}:${item.hash}`, item);
      } else {
        const item = evidence('WEAK', 'HOST_DOM', 'GENERAL_TEXT', successMatch[0], 'generic-copy');
        found.set(`${item.source}:${item.type}:${item.hash}`, item);
      }
    }
    if (hasQualifiedSubmissionEvidence([...found.values()])) break;
    await page.waitForTimeout(1000);
  }
  return [...found.values()];
}

/**
 * Did the submit actually land? Don't assume a click == success. Look for success
 * URL patterns or confirmation copy (SV/EN). Returns false when we can't tell, so
 * the caller can flag it for review instead of silently claiming success.
 */
export async function verifySubmitted(page: Page, beforeUrl: string): Promise<boolean> {
  return hasQualifiedSubmissionEvidence(await collectHostSubmissionEvidence(page, beforeUrl));
}

/**
 * Ground-truth Q&A snapshot of the form AS THE PAGE SEES IT (works for every
 * engine — this reads the DOM, not what an engine believes it typed). Captured
 * right before submit and attached to the Slutrapport so the user can audit
 * exactly which questions were answered with what. Passwords/hidden excluded.
 */
export async function snapshotFormAnswers(page: { evaluate: <R>(fn: () => R) => Promise<R> }): Promise<Array<{ q: string; a: string }>> {
  try {
    return await page.evaluate(() => {
      const text = (n: Element | null) => n?.textContent?.replace(/\s+/g, ' ').trim() || '';
      const visible = (el: Element) => {
        const r = el.getBoundingClientRect();
        const s = window.getComputedStyle(el);
        return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
      };
      const labelFor = (el: Element) => {
        const e = el as HTMLInputElement;
        return (
          (e.id ? text(document.querySelector(`label[for="${CSS.escape(e.id)}"]`)) : '') ||
          text(e.closest('label')) ||
          e.getAttribute('aria-label') ||
          text(e.closest('.field, .form-group, .form-field, fieldset, div')?.querySelector('label, legend, .label') ?? null) ||
          e.getAttribute('placeholder') ||
          e.name || e.id || ''
        ).slice(0, 110);
      };
      const out: Array<{ q: string; a: string }> = [];
      const seen = new Set<string>();
      for (const el of Array.from(document.querySelectorAll('input, textarea, select')) as Array<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) {
        const type = ((el as HTMLInputElement).type || el.tagName).toLowerCase();
        if (['hidden', 'password', 'submit', 'button', 'image', 'reset'].includes(type)) continue;
        if (!visible(el)) continue;
        const q = labelFor(el);
        if (!q) continue;
        let a = '';
        if (type === 'checkbox' || type === 'radio') {
          if (!(el as HTMLInputElement).checked) continue;
          a = '[SELECTED]';
        } else if (el.tagName.toLowerCase() === 'select') {
          a = (el as HTMLSelectElement).value ? '[SELECTED]' : '';
        } else if (type === 'file') {
          a = (el as HTMLInputElement).files?.length ? '[FILE_ATTACHED]' : '';
        } else {
          a = String((el as HTMLInputElement | HTMLTextAreaElement).value || '') ? '[FILLED]' : '';
        }
        a = a.replace(/\s+/g, ' ').trim().slice(0, 140);
        if (!a) continue;
        const key = `${q}|${a}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ q, a });
        if (out.length >= 40) break;
      }
      return out;
    });
  } catch {
    return [];
  }
}

/**
 * Secondary page-based proof (privacy-first — no inbox access): when the portal
 * has a candidate account, its "Mina ansökningar / My applications" list is a
 * first-party receipt. Navigate there in the SAME session and look for the job
 * title. Read-only: navigates and returns; never clicks actions in the list.
 */
export async function verifyViaApplicationsList(page: Page, jobTitle: string): Promise<boolean> {
  return Boolean(await verifyViaApplicationsListEvidence(page, jobTitle));
}

export async function verifyViaApplicationsListEvidence(page: Page, jobTitle: string, jobKey = jobTitle): Promise<HostSubmissionEvidence | null> {
  try {
    const link = await findAction(page, ['mina ansökningar', 'my applications', 'mina sidor', 'application status', 'ansökningsstatus', 'candidate home']);
    if (!link) return null;
    const beforeUrl = page.url();
    await link.click({ timeout: 5000 }).catch(() => {});
    await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
    await page.waitForTimeout(1500);
    const needle = jobTitle.trim().slice(0, 24).toLowerCase();
    const matchedRow = needle.length >= 6 ? await page.evaluate((titlePrefix) => {
      const status = /(skickad|inskickad|mottagen|under granskning|received|submitted|in review|applied)/i;
      const selectors = 'tr, li, [role="row"], article, [data-testid*="application" i], [class*="application" i], [class*="job" i]';
      const rows = Array.from(document.querySelectorAll(selectors));
      for (const row of rows) {
        const text = (row.textContent || '').replace(/\s+/g, ' ').trim();
        if (text.toLowerCase().includes(titlePrefix) && status.test(text)) return text.slice(0, 500);
      }
      return '';
    }, needle).catch(() => '') : '';
    if (matchedRow) {
      return evidence('STRONG', 'PORTAL_APPLICATION_LIST', 'PORTAL_APPLICATION_ID', matchedRow, evidenceHash(jobKey));
    }
    // Not found — go back so the caller's page state is untouched.
    await page.goto(beforeUrl, { waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {});
    return null;
  } catch {
    return null;
  }
}

export async function visibleValidationErrors(page: Page): Promise<string[]> {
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
