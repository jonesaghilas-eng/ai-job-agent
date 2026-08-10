/**
 * Form extraction, classification, and field detection for the apply worker.
 *
 * Scans pages for form fields, classifies page types (form/login/captcha/…),
 * finds clickable actions, and detects submit candidates.
 */

import type { ElementHandle, Frame, Page } from 'playwright';
import { pageRoots } from './browser-session.js';
import type { RawField, PageClassification } from './types.js';
import type { BrowserActionBroker } from './browser-action-broker.js';
import { logger } from './logger.js';

const log = logger('form-extractor');

// ── Action label constants ─────────────────────────────────────────────────

export const NEXT_ACTIONS = ['next', 'continue', 'fortsätt', 'nästa', 'proceed', 'save and continue', 'spara och fortsätt', 'vidare'];

export const INITIAL_APPLY_ACTIONS = [
  'apply now',
  'apply for this job',
  'apply to this job',
  'apply',
  'application',
  'ansök nu',
  'ansök här',
  'ansök till tjänsten',
  'sök tjänsten',
  'ansök',
  'start application',
  'starta ansökan',
  'börja ansökan',
  'skicka ansökan',
  'submit cv',
  'send cv',
  'ladda upp cv',
];

export const LOGIN_ACTIONS = [
  'log in', 'login', 'sign in', 'continue', 'fortsätt', 'nästa', 'logga in', 'signa in',
  'continue with email', 'fortsätt med e-post', 'e-post', 'email', 'mail', 'use email',
];

export const CREATE_ACCOUNT_ACTIONS = [
  'create account', 'sign up', 'register', 'registrera', 'skapa konto', 'create profile',
  'new account', 'nytt konto', 'continue', 'fortsätt', 'nästa', 'continue with email',
  'fortsätt med e-post', 'use email', 'email', 'e-post',
];

export const CREATE_ACCOUNT_LINKS = [
  'create account', 'sign up', 'register', 'registrera', 'skapa konto', 'skapa profil',
  'new account', 'nytt konto', 'don’t have an account', "don't have an account",
  'no account', 'inget konto', 'har inget konto', 'ny kandidat', 'create candidate profile',
  'fortsätt med e-post', 'continue with email', 'use email', 'email',
];

export const SUBMIT_ACTIONS = [
  'submit application',
  'submit',
  'send application',
  'send',
  'skicka ansökan',
  'skicka in ansökan',
  'skicka in',
  'skicka',
  'slutför ansökan',
  'slutför',
  'lämna in ansökan',
  'lämna in',
  'ansök',
  'finish',
  'complete application',
];

// ── Field extraction ───────────────────────────────────────────────────────

export async function extractFieldCandidates(
  root: Page | Frame,
): Promise<{ handles: ElementHandle[]; metas: ({ type: string; label: string; options?: string[]; required?: boolean; value?: string } | null)[] }> {
  const handles = await root.$$('input, textarea, select, [contenteditable="true"]');
  // String.raw is essential here: a normal template literal turns regex escapes
  // such as \s and \b into different characters before Playwright evaluates the
  // script in the page. That made this evaluator throw and every real form look
  // like it contained zero fields.
  const metas = await root.evaluate(String.raw`(() => {
    const elements = Array.from(document.querySelectorAll('input, textarea, select, [contenteditable="true"]'));
    const text = (node) => (node && node.textContent ? node.textContent.replace(/\s+/g, ' ').trim() : '');
    return elements.map((el) => {
      const e = el;
      const tag = e.tagName.toLowerCase();
      const type = tag === 'select'
        ? 'select'
        : tag === 'textarea'
          ? 'textarea'
          : e.getAttribute('contenteditable') === 'true'
            ? 'textarea'
            : (e.type || 'text');
      const style = window.getComputedStyle(e);
      const rect = e.getBoundingClientRect();
      const visible = rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none' && parseFloat(style.opacity) > 0 && style.pointerEvents !== 'none' && e.getAttribute('aria-hidden') !== 'true';
      const parent = e.closest('label') || e.closest('[data-testid], .field, .form-group, .form-field, .form-row, .row, p, div, form');
      let parentText = parent ? text(parent) : '';
      const ownText = text(e);
      if (ownText && parentText.includes(ownText)) {
        parentText = parentText.split(ownText).join('').replace(/\s+/g, ' ').trim();
      }
      // Some portals (Teamtailor) keep the legal consent in a hidden input such as
      // candidate[consent_given] while showing the terms sentence in the visible parent.
      // Detect this and present it as a checkbox so the mapper can answer it from the
      // user's stored terms consent, and fill() can write the hidden value.
      const consentName = (e.getAttribute('name') || '') + ' ' + (e.id || '');
      const isConsentHidden = type === 'hidden'
        && /consent|samtycke|villkor|integritet|privacy|gdpr/i.test(consentName)
        && /villkor|integritet|personuppgift|samtycke|privacy|gdpr|consent|policy|godkänner/i.test(parentText);
      if (isConsentHidden) {
        return {
          type: 'checkbox',
          label: parentText.slice(0, 240),
          required: true,
          value: e.value || '',
          id: e.id,
          name: e.getAttribute('name') || '',
        };
      }
      // File upload widgets are often hidden behind custom dropzones (Recman,
      // Workday, Teamtailor). Keep hidden file inputs so uploadCv() can attach
      // the CV directly; hide/visibility only disqualifies ordinary fields.
      if (type !== 'file' && !visible) return null;
      if (['hidden', 'submit', 'button', 'image', 'reset'].includes(type)) return null;
      const labelledBy = (e.getAttribute('aria-labelledby') || '')
        .split(/\s+/)
        .map((id) => text(document.getElementById(id)))
        .filter(Boolean)
        .join(' ');
      const idLabel = e.id ? text(document.querySelector('label[for="' + CSS.escape(e.id) + '"]')) : '';
      const placeholder = e.getAttribute('placeholder') || '';
      const placeholderLooksLikeExample = /(@|https?:\/\/|\b\d{2,}[-\s]?\d{2,}|\bxxx+\b|example|exempel)/i.test(placeholder);
      const label =
        labelledBy ||
        e.getAttribute('aria-label') ||
        e.getAttribute('title') ||
        (/^(off|on)$/i.test(e.getAttribute('autocomplete') || '') ? '' : e.getAttribute('autocomplete')) ||
        (e.labels && e.labels[0]?.textContent?.trim()) ||
        idLabel ||
        parentText.slice(0, 180) ||
        (placeholderLooksLikeExample ? '' : placeholder) ||
        e.getAttribute('name') ||
        e.id ||
        '';
      const meaningfulLabel = label.replace(/[\s:._-]+/g, '').trim();
      if ((type === 'checkbox' || type === 'radio') && !e.required && !e.getAttribute('aria-required') && meaningfulLabel.length < 4) return null;
      if ((type === 'checkbox' || type === 'radio') && /chakra-switch__input|cookie|cookies/i.test([e.className || '', label].join(' ')) && !/villkor|integritet|privacy|gdpr|samtycke|consent|terms/i.test(label)) return null;
      const options =
        tag === 'select'
          ? Array.from(e.options).map((o) => o.text || o.value).filter(Boolean)
          : undefined;
      const required = e.required || e.getAttribute('aria-required') === 'true' || label.includes('*');
      let value = '';
      if (tag === 'select') {
        value = e.value || '';
      } else if (tag === 'textarea') {
        value = e.value || '';
      } else if (e.getAttribute('contenteditable') === 'true') {
        value = e.textContent || '';
      } else if (type === 'checkbox' || type === 'radio') {
        value = e.checked ? (e.value || '') : '';
      } else {
        value = e.value || '';
      }
      return { type, label, options, required, value, id: e.id, name: e.getAttribute('name') || '' };
    });
  })()`) as ({ type: string; label: string; options?: string[]; required?: boolean; value?: string; id?: string; name?: string } | null)[];
  return { handles, metas };
}

export async function extractFields(
  page: Page,
): Promise<{ fields: RawField[]; handles: ElementHandle[]; fileHandles: ElementHandle[] }> {
  const fields: RawField[] = [];
  const kept: ElementHandle[] = [];
  const fileHandles: ElementHandle[] = [];

  for (const root of pageRoots(page)) {
    const { handles, metas } = await extractFieldCandidates(root).catch(() => ({ handles: [], metas: [] }));
    for (let i = 0; i < handles.length; i++) {
      const h = handles[i];
      const meta = metas[i];
      if (!meta) continue;
      // Save-job / job-alert widgets are NOT the application form. easyapply pages
      // put a "Spara jobb"/"bevaka" email-signup next to the ad; filling + submitting
      // it looked like an application ("Fyllde 3 av 3 — Spara jobb …") but only
      // subscribed to alerts. Never treat those fields as apply fields.
      if (/spara jobb|bevaka (jobb|annons)|jobbevakning|jobbagent|job ?alert|prenumerera|subscribe|nyhetsbrev|newsletter/i.test(meta.label)) {
        continue;
      }
      if (meta.type === 'file') {
        const label = `${meta.label} ${(meta as { id?: string }).id ?? ''} ${(meta as { name?: string }).name ?? ''}`.toLowerCase();
        // Never attach the CV to an unlabeled/generic file control: it may be a
        // photo, portfolio or cover-letter slot. Ambiguity becomes a waitpoint.
        if (isCvUploadLabel(label)) fileHandles.push(h);
        continue;
      } // CV upload, handled separately
      if (!meta.required && /^(andra svar|other answer|other response)$/i.test(meta.label.trim())) {
        continue;
      }
      fields.push({ name: `field_${kept.length}`, label: meta.label, type: meta.type, options: meta.options, required: meta.required, value: meta.value ?? '' });
      kept.push(h);
    }

    // Google Forms and many React ATS widgets expose choices through ARIA rather
    // than native inputs. Treat each group as one field so the mapper sees the
    // actual question and options, and fill() can click the selected option.
    const customGroups = await root.$$('[role="radiogroup"], [role="list"]');
    if (customGroups.length > 0) {
      // String evaluator for the same reason as extractFieldCandidates — with the
      // extra twist that tsx/esbuild wraps inner helper arrows in a __name(...)
      // call that doesn't exist inside the page, so a serialized closure throws
      // and .catch() silently dropped every group. querySelectorAll returns the
      // same document order as $$ above, so metas[i] belongs to customGroups[i].
      const groupMetas = await root.evaluate(String.raw`(() => {
        const text = (element) => (element && element.textContent ? element.textContent.replace(/\s+/g, ' ').trim() : '');
        const visible = (element) => {
          const rect = element.getBoundingClientRect();
          const style = window.getComputedStyle(element);
          return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
        };
        return Array.from(document.querySelectorAll('[role="radiogroup"], [role="list"]')).map((node) => {
          const controls = Array.from(node.querySelectorAll('[role="radio"], [role="checkbox"]')).filter(visible);
          if (!controls.length) return null;
          const roles = new Set(controls.map((control) => control.getAttribute('role')));
          if (roles.size !== 1) return null;
          const container = node.closest('[role="listitem"], fieldset, .field, .form-group, .form-field, .form-row, .row, p, div, form') || node.parentElement;
          const labelledBy = (node.getAttribute('aria-labelledby') || '')
            .split(/\s+/).map((id) => text(document.getElementById(id))).filter(Boolean).join(' ');
          const question = labelledBy
            || text(container ? container.querySelector('.M7eMe, legend, [role="heading"], .question, .label') : null)
            || text(container).replace(text(node), '').replace(/Obligatorisk|Required/gi, '').trim();
          const options = controls.map((control) =>
            control.getAttribute('aria-label')
            || control.getAttribute('data-value')
            || text(control.closest('label, [role="listitem"], div')),
          ).map((value) => value.replace(/\s+/g, ' ').trim()).filter(Boolean);
          const required = node.getAttribute('aria-required') === 'true'
            || (container ? container.getAttribute('aria-required') === 'true' : false)
            || /\*|Obligatorisk|Required/i.test(text(container));
          return {
            type: roles.has('radio') ? 'custom_radio' : 'custom_checkbox',
            label: question || options.join(' / '),
            options,
            required: Boolean(required),
          };
        });
      })()`).catch(() => null) as ({ type: string; label: string; options: string[]; required: boolean } | null)[] | null;
      for (let i = 0; i < customGroups.length; i++) {
        const meta = groupMetas?.[i];
        if (!meta || !meta.options.length) continue;
        fields.push({ name: `field_${kept.length}`, ...meta });
        kept.push(customGroups[i]);
      }
    }

    // Native HTML radio groups are often wrapped in <label> option nodes (Teamtailor,
    // Workday, etc.). Treat each name-group as one field so the mapper sees the
    // question and the filler can select the verified option by label.
    const fileCount = await root.evaluate(String.raw`(() => document.querySelectorAll('input[type=file]').length)()`).catch(() => 0);
    log.info({ message: `step file input count: ${fileCount}` });
    const radioGroups = await root.evaluate(String.raw`(() => {
      const text = (element) => (element && element.textContent ? element.textContent.replace(/\s+/g, ' ').trim() : '');
      const visible = (element) => {
        const rect = element.getBoundingClientRect();
        const style = window.getComputedStyle(element);
        return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
      };
      const radioOptionText = (radio) => {
        return [
          radio.getAttribute('aria-label') || '',
          radio.id ? text(document.querySelector('label[for="' + CSS.escape(radio.id) + '"]')) : '',
          text(radio.closest('label')),
          radio.value || '',
        ].filter(Boolean).join(' ').trim();
      };
      const radioGroupQuestion = (radios) => {
        const first = radios[0];
        const container = first.closest('fieldset')
          || first.closest('[role="group"], .field, .form-group, .form-field, .form-row')
          || first.parentElement;
        const legend = container ? text(container.querySelector('legend, [role="heading"], .question, .label, .M7eMe')) : '';
        if (legend) return legend;
        if (!container) return '';
        let leftover = text(container);
        for (const radio of radios) {
          const optionText = radioOptionText(radio);
          if (optionText) leftover = leftover.split(optionText).join('');
        }
        return leftover.replace(/Obligatorisk|Required/gi, '').replace(/\s+/g, ' ').trim();
      };
      const elements = Array.from(document.querySelectorAll('input[type="radio"]')).filter(visible);
      const byName = new Map();
      for (const el of elements) {
        if (!el.name) continue;
        if (!byName.has(el.name)) byName.set(el.name, []);
        byName.get(el.name).push(el);
      }
      const groups = [];
      for (const [name, radios] of byName.entries()) {
        if (radios.length < 2) continue;
        const question = radioGroupQuestion(radios);
        if (!question) continue;
        const options = radios.map((radio) => radioOptionText(radio) || radio.value).filter(Boolean);
        if (!options.length) continue;
        const container = radios[0].closest('fieldset')
          || radios[0].closest('[role="group"], .field, .form-group, .form-field, .form-row')
          || radios[0].parentElement;
        const required = radios.some((radio) => radio.required || radio.getAttribute('aria-required') === 'true')
          || /\*|Obligatorisk|Required/i.test(text(container));
        groups.push({ name, question, options, required });
      }
      return groups;
    })()`).catch(() => []) as { name: string; question: string; options: string[]; required: boolean }[];
    for (const group of radioGroups ?? []) {
      // Escape the name for a CSS attribute selector; radio names often contain brackets.
      const safeName = group.name.replace(/[\"]/g, '\\$&');
      const firstHandle = await root.$(`input[type="radio"][name="${safeName}"]`);
      if (!firstHandle) continue;
      fields.push({
        name: `field_${kept.length}`,
        label: group.question,
        type: 'radio',
        options: group.options,
        required: group.required,
        value: '',
      });
      kept.push(firstHandle);
    }
  }
  return { fields, handles: kept, fileHandles };
}

export function isCvUploadLabel(label: string): boolean {
  const normalized = label.toLowerCase().replace(/\s+/g, ' ').trim();
  return /\bcv\b|resume|résumé|curriculum vitae|meritförteckning/.test(normalized)
    && !/photo|foto|bild|image|video|motivation|cover letter|personligt brev|letter/.test(normalized);
}

// ── Page classification ────────────────────────────────────────────────────

export async function classifyPage(page: Page): Promise<PageClassification> {
  const url = page.url();
  const title = await page.title().catch(() => '');
  let body = '';
  try { body = await page.locator('body').innerText({ timeout: 3000 }); } catch { /* ignore */ }
  const haystack = `${url} ${title} ${body.slice(0, 4000)}`.toLowerCase();
  const provider =
    /teamtailor/.test(haystack) ? 'Teamtailor' :
      /workday|myworkdayjobs/.test(haystack) ? 'Workday' :
        /greenhouse/.test(haystack) ? 'Greenhouse' :
          /lever\.co|jobs\.lever/.test(haystack) ? 'Lever' :
            /ashbyhq|ashby/.test(haystack) ? 'Ashby' :
              /smartrecruiters/.test(haystack) ? 'SmartRecruiters' :
                /arbetsformedlingen|platsbanken|jobtech/.test(haystack) ? 'Platsbanken' :
                  'Generic';

  const captchaBySelector = await page
    .locator('iframe[src*="recaptcha"], iframe[src*="hcaptcha"], .g-recaptcha, [data-sitekey], .captcha, [data-inject-captcha]')
    .count()
    .catch(() => 0);
  const captchaByText = await page
    .locator('text=/captcha|robot/i')
    .count()
    .catch(() => 0);
  const hasCaptcha = captchaBySelector > 0 || captchaByText > 0;
  const hasPassword = (await Promise.all(pageRoots(page).map((root) =>
    root.locator('input[type=password]:visible').count().catch(() => 0),
  ))).some((count) => count > 0);
  const fillableCount = (await Promise.all(pageRoots(page).map((root) =>
    root.locator('input:not([type=hidden]):not([type=submit]):not([type=button]), textarea, select, [contenteditable="true"]').count().catch(() => 0),
  ))).reduce((sum, count) => sum + count, 0);
  const looksConfirmed = /(tack för din ansökan|ansökan (har )?(skickats|mottagits|registrerats|tagits emot)|thank you for (your )?appl|application (was )?(received|submitted|sent|complete)|your application has been)/i.test(`${url} ${title} ${body}`);

  const blockers: string[] = [];
  if (hasCaptcha) blockers.push('captcha');
  // A page with a password field and very few other fields is a portal login.
  // Portals that combine account creation with the apply form have many other
  // fields and should be classified as the apply form itself.
  const isLogin = hasPassword && fillableCount <= 3;
  if (isLogin) blockers.push('login');

  let pageKind: PageClassification['pageKind'] = 'unknown';
  if (looksConfirmed) pageKind = 'confirmation';
  else if (hasCaptcha) pageKind = 'captcha';
  else if (isLogin) pageKind = 'login';
  else if (fillableCount > 0) pageKind = 'form';
  else if (/ansök|apply|application|career|jobb|job/.test(haystack)) pageKind = 'external_listing';

  return { provider, pageKind, blockers };
}

// ── Consent handling ───────────────────────────────────────────────────────

export async function acceptConsent(page: Page, broker: BrowserActionBroker): Promise<void> {
  for (const root of pageRoots(page)) {
    // Cookie banners are not portal terms. Prefer the privacy-preserving choice
    // and never opt the candidate into marketing/tracking just to reach a form.
    for (const t of ['Endast nödvändiga', 'Bara nödvändiga', 'Avvisa alla', 'Neka alla', 'Only necessary', 'Necessary only', 'Reject all', 'Decline all']) {
      const b = root.locator(`button:has-text("${t}")`).first();
      if (await b.count().catch(() => 0)) {
        const authorization = await broker.authorize({
          kind: 'CLICK',
          currentUrl: page.url(),
          description: t,
          isFormSubmit: false,
          insideForm: false,
          purpose: 'COOKIE_PREFERENCE',
        });
        if (authorization === 'DENY') continue;
        await b.click({ timeout: 4000 }).catch(() => {});
        return;
      }
    }
  }
}

// ── Action detection ───────────────────────────────────────────────────────

export function includesAny(value: string, needles: string[]): boolean {
  const v = value.toLowerCase().replace(/\s+/g, ' ').trim();
  return needles.some((needle) => v.includes(needle.toLowerCase().replace(/\s+/g, ' ').trim()));
}

export function actionScore(meta: { label: string; href?: string | null }, labels: string[]): number {
  const haystack = `${meta.label} ${meta.href ?? ''}`.toLowerCase().replace(/\s+/g, ' ').trim();
  let score = 0;
  for (let i = 0; i < labels.length; i++) {
    const label = labels[i].toLowerCase();
    if (haystack === label) score += 100 - i;
    else if (haystack.startsWith(label)) score += 70 - i;
    else if (haystack.includes(label)) score += 35 - i;
  }
  if (/manual|manually|without|e-?mail|email|e-post|cv|resume|register|registrera|skapa konto|create account|candidate account|ansök med/.test(haystack)) {
    score += 80;
  }
  if (/linkedin|google|facebook|apple|indeed|oauth|social|sso|single sign/.test(haystack)) {
    score -= 120;
  }
  if (/x\.com\/intent|twitter\.com\/intent|facebook\.com\/sharer|linkedin\.com\/share|share=|\bdel(a|ning)?\b|\bshare\b/.test(haystack)) {
    score -= 1000;
  }
  if (/cancel|avbryt|back|tillbaka|withdraw|unsubscribe/.test(haystack)) score -= 200;
  return score;
}

export async function findAction(page: Page, labels: string[]): Promise<ElementHandle | null> {
  let best: { handle: ElementHandle; score: number } | null = null;
  for (const root of pageRoots(page)) {
    const candidates = await root.$$('button, a, input[type=submit], input[type=button], input[type=image], [role=button]');
    for (const h of candidates) {
      const meta = await h.evaluate((el) => {
        const e = el as HTMLElement;
        const style = window.getComputedStyle(e);
        const input = e as HTMLInputElement;
        const label = [
          e.innerText,
          e.textContent,
          e.getAttribute('aria-label'),
          e.getAttribute('title'),
          input.value,
        ].filter(Boolean).join(' ');
        const href = (e as HTMLAnchorElement).href || e.getAttribute('href');
        const rect = e.getBoundingClientRect();
        const disabled = input.disabled || e.getAttribute('aria-disabled') === 'true';
        const visible = rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        const top = document.elementFromPoint(cx, cy);
        const occluded = Boolean(top && top !== e && !e.contains(top) && !top.contains(e));
        return { label, href, disabled, visible, occluded };
      }).catch(() => null);
      if (!meta || meta.disabled || !meta.visible || meta.occluded) continue;
      // Never treat save-job / job-alert / newsletter buttons as apply actions —
      // "Spara"-widget clicks masqueraded as submits on easyapply pages.
      if (/spara jobb|bevaka|jobbevakning|jobbagent|job ?alert|prenumerera|subscribe|nyhetsbrev|newsletter/i.test(meta.label)) continue;
      if (/x\.com\/intent|twitter\.com\/intent|facebook\.com\/sharer|linkedin\.com\/share|share=|\bdel(a|ning)?\b|\bshare\b/i.test(`${meta.label} ${meta.href ?? ''}`)) continue;
      if (!includesAny(`${meta.label} ${meta.href ?? ''}`, labels)) continue;
      const score = actionScore(meta, labels);
      if (!best || score > best.score) best = { handle: h, score };
    }
  }
  return best?.handle ?? null;
}

export async function hasAction(page: Page, labels: string[]): Promise<boolean> {
  const h = await findAction(page, labels);
  return Boolean(h);
}

export async function hasSubmitCandidate(page: Page): Promise<boolean> {
  if (await hasAction(page, SUBMIT_ACTIONS)) return true;
  const counts = await Promise.all(pageRoots(page).map((root) =>
    root.locator('form button[type=submit], form input[type=submit], button[type=submit], input[type=submit]').count().catch(() => 0),
  ));
  return counts.some((count) => count > 0);
}

// ── Field counting / waiting ───────────────────────────────────────────────

export async function countFillableFields(page: Page): Promise<number> {
  const counts = await Promise.all(pageRoots(page).map((root) =>
    root.locator('input:not([type=hidden]):not([type=submit]):not([type=button]), textarea, select, [contenteditable="true"]').count().catch(() => 0),
  ));
  return counts.reduce((sum, count) => sum + count, 0);
}

export async function waitForAnyFormField(page: Page, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  let pass = 0;
  while (Date.now() < deadline) {
    if (await countFillableFields(page) > 0) return true;
    // Nudge lazy SPA renders (Teamtailor et al) — some portals only mount the form
    // once it scrolls into view. Alternate bottom/top.
    await page
      .evaluate((down) => window.scrollTo(0, down ? document.body.scrollHeight : 0), pass % 2 === 0)
      .catch(() => {});
    pass++;
    await page.waitForTimeout(600);
  }
  return false;
}
