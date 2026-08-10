/**
 * Form filling functions for the apply worker.
 *
 * Handles deterministic form filling via Playwright, including label-based field
 * detection, autonomous option selection, CV upload, and aggressive autofill
 * for required fields.
 */

import type { ElementHandle, Frame, Page } from 'playwright';
import { humanType, pageRoots, ensurePageNameShim } from './browser-session.js';
import { findAction } from './form-extractor.js';
import type { QueueItem, RawField, FieldAnswer, FilledField, MissingField } from './types.js';
import type { BrowserActionBroker, ProposedBrowserAction } from './browser-action-broker.js';
import { logger } from './logger.js';
import { cssEscapeIdentifier } from './css-escape.js';
const log = logger('form-filler');

type RadioPickResult = {
  ok: boolean;
  error?: string;
  wanted?: string;
  originalConnected?: boolean;
  originalId?: string;
  originalName?: string;
  radiosFound?: Array<{ id: string; label: string; checked: boolean; connected: boolean }>;
  pickedId?: string;
  pickedBeforeClick?: boolean;
  pickedAfterClick?: boolean;
  pickedConnected?: boolean;
  reason?: string;
};

function normalizedOptionText(value: string): string {
  return value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLocaleLowerCase('sv-SE')
    .replace(/[^a-z0-9åäö]+/g, ' ')
    .trim();
}

/**
 * Deterministic React-Select/ARIA combobox support. It selects only an exact
 * normalized label or one unambiguous fuzzy label; it never picks the first
 * option merely because it exists.
 */
export async function selectAriaComboboxOption(
  page: Page,
  handle: ElementHandle,
  wantedValue: string,
): Promise<boolean> {
  const metadata = await handle.evaluate((element) => ({
    role: (element as Element).getAttribute('role') || '',
    ariaAutocomplete: (element as Element).getAttribute('aria-autocomplete') || '',
    ariaControls: (element as Element).getAttribute('aria-controls') || '',
    id: (element as HTMLElement).id || '',
  })).catch(() => null);
  if (!metadata || !(
    metadata.role === 'combobox'
    || metadata.ariaAutocomplete === 'list'
    || /react-select|combobox/i.test(`${metadata.id} ${metadata.ariaControls}`)
  )) return false;

  const wanted = normalizedOptionText(wantedValue);
  if (!wanted) return false;
  await handle.scrollIntoViewIfNeeded({ timeout: 4000 }).catch(() => {});
  await handle.click({ timeout: 5000 });
  await handle.fill(wantedValue, { timeout: 5000 });

  const frame = await handle.ownerFrame();
  const root = frame ?? page;
  const controlledId = metadata.ariaControls.replace(/(["\\])/g, '\\$1');
  const scoped = metadata.ariaControls
    ? root.locator(`[id="${controlledId}"] [role="option"]:visible`)
    : root.locator('[role="listbox"] [role="option"]:visible, [role="option"]:visible');
  await scoped.first().waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});
  const count = Math.min(await scoped.count().catch(() => 0), 100);
  if (count === 0) return false;
  const labels: Array<{ index: number; normalized: string }> = [];
  for (let index = 0; index < count; index += 1) {
    const text = await scoped.nth(index).innerText({ timeout: 1000 }).catch(() => '');
    const normalized = normalizedOptionText(text);
    if (normalized) labels.push({ index, normalized });
  }
  const exact = labels.filter((entry) => entry.normalized === wanted);
  const fuzzy = exact.length === 0
    ? labels.filter((entry) => entry.normalized.includes(wanted) || wanted.includes(entry.normalized))
    : [];
  const match = exact.length === 1 ? exact[0] : fuzzy.length === 1 ? fuzzy[0] : null;
  if (!match) return false;

  await scoped.nth(match.index).click({ timeout: 5000 });
  const inputValue = await handle.inputValue({ timeout: 2000 }).catch(() => '');
  if (normalizedOptionText(inputValue) === wanted) return true;
  return handle.evaluate((element, expected) => {
    const input = element as HTMLInputElement;
    const wrapper = (element as Element).closest('[class*="select" i], [class*="control" i], [role="combobox"]')?.parentElement
      ?? (element as Element).parentElement;
    const normalize = (value: string) => value
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLocaleLowerCase('sv-SE')
      .replace(/[^a-z0-9åäö]+/g, ' ')
      .trim();
    return normalize(input.value || '') === expected
      || normalize(wrapper?.textContent || '').includes(expected);
  }, wanted).catch(() => false);
}

// ── Core fill ──────────────────────────────────────────────────────────────

function opaqueValueRef(answer: FieldAnswer): string | null {
  const clean = (value: string) => value.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 200);
  if (answer.sourceKind === 'HOST_CREDENTIAL' || answer.reason === 'apply_account_password' || answer.reason === 'host_credential_ref') {
    return `CredentialRef:${clean(answer.sourceId || answer.canonicalKey || 'portal.account.password')}`;
  }
  if (answer.sourceId || answer.sourceKind) {
    return `FactRef:${clean(`${answer.sourceKind ?? 'HOST'}:${answer.sourceId || answer.canonicalKey || answer.reason || 'value'}`)}`;
  }
  if (/^(candidate_|waitpoint_transient_|decline_marketing|current_grounded_)/.test(answer.reason ?? '')) {
    return `FactRef:${clean(`host:${answer.reason}`)}`;
  }
  return null;
}

export async function fill(
  page: Page,
  handles: ElementHandle[],
  fields: RawField[],
  answers: FieldAnswer[],
  broker: BrowserActionBroker,
) {
  // tsx/esbuild rewrites some nested page closures with `__name`, which only exists
  // in the Node module scope; Playwright serializes them with .toString(), so every
  // root needs the shim before any h.evaluate runs.
  for (const root of pageRoots(page)) {
    await ensurePageNameShim(root).catch(() => {});
  }

  const currentUrl = page.url();
  const filled: FilledField[] = [];
  const missing: MissingField[] = [];
  const byName = new Map(answers.map((a) => [a.name, a]));
  for (const field of fields) {
    const a = byName.get(field.name);
    const label = field.label || field.name;
    if (!a?.value) {
      if (field.required) missing.push({ label, name: field.name, reason: a?.reason || 'missing_answer', required: true });
      continue;
    }
    const idx = Number(a.name.replace('field_', ''));
    const h = handles[idx];
    if (!h) {
      if (field.required) missing.push({ label, name: field.name, reason: 'field_handle_missing', required: true });
      continue;
    }
    const valueRef = opaqueValueRef(a);
    const authorization = await broker.authorize({
      kind: 'FILL',
      currentUrl,
      fieldType: `${field.type ?? 'text'} ${label}`,
      valueRef: valueRef ?? undefined,
    });
    if (authorization === 'DENY') {
      if (field.required) {
        missing.push({
          label,
          name: field.name,
          reason: valueRef ? 'browser_action_broker_denied_fill' : 'opaque_fact_reference_required',
          required: true,
        });
      }
      continue;
    }
    try {
      // Bring it into view first — fixes "element not interactable / obscured".
      await h.scrollIntoViewIfNeeded({ timeout: 4000 }).catch(() => {});
      const tag = await h.evaluate((el) => (el as HTMLElement).tagName.toLowerCase());
      if (field.type === 'custom_radio' || field.type === 'custom_checkbox') {
        const selected = await h.evaluate((groupNode, data) => {
          const group = groupNode as Element;
          const norm = (value: string) => value.toLowerCase().replace(/\s+/g, ' ').trim();
          const text = (element: Element | null) => element?.textContent?.replace(/\s+/g, ' ').trim() || '';
          const wanted = norm(data.answer);
          const controls = Array.from(group.querySelectorAll(
            data.type === 'custom_radio' ? '[role="radio"]' : '[role="checkbox"]',
          ));
          const options = controls.map((control) => ({
            control: control as HTMLElement,
            label: norm(control.getAttribute('aria-label') || control.getAttribute('data-value') || text(control.closest('label, [role="listitem"], div'))),
          }));
          const targets = data.type === 'custom_checkbox'
            ? wanted.split(/[,;|]/).map((value) => value.trim()).filter(Boolean)
            : [wanted];
          let clicked = 0;
          for (const target of targets) {
            const match = options.find((option) => option.label === target)
              || options.find((option) => option.label.includes(target) || target.includes(option.label))
              || (/^(true|yes|ja|1)$/.test(target) ? options.find((option) => /^(ja|yes)$/.test(option.label)) : undefined)
              || (/^(false|no|nej|0)$/.test(target) ? options.find((option) => /^(nej|no)$/.test(option.label)) : undefined);
            if (!match) continue;
            if (match.control.getAttribute('aria-checked') !== 'true') match.control.click();
            clicked++;
            if (data.type === 'custom_radio') break;
          }
          return clicked > 0;
        }, { answer: a.value, type: field.type }).catch(() => false);
        if (!selected) throw new Error('custom_choice_failed');
      } else if (await selectAriaComboboxOption(page, h, a.value)) {
        // React-Select and similar ARIA widgets are now selected and verified.
      } else if (tag === 'select') {
        let selected = false;
        await h.selectOption({ label: a.value }).then(() => { selected = true; }).catch(() => {});
        if (!selected) await h.selectOption(a.value).then(() => { selected = true; }).catch(() => {});
        if (!selected) {
          selected = await h.evaluate((el, value) => {
            const select = el as HTMLSelectElement;
            const norm = (v: string) => v.toLowerCase().replace(/\s+/g, ' ').trim();
            const wanted = norm(value);
            const option = Array.from(select.options).find((o) => {
              const haystack = norm(`${o.text} ${o.value}`);
              return Boolean(o.value) && (haystack === wanted || haystack.includes(wanted) || wanted.includes(haystack));
            });
            if (!option) return false;
            select.value = option.value;
            select.dispatchEvent(new Event('input', { bubbles: true }));
            select.dispatchEvent(new Event('change', { bubbles: true }));
            return true;
          }, a.value).catch(() => false);
        }
        if (!selected) throw new Error('select_failed');
      } else {
        const type = await h.evaluate((el) => (el as HTMLInputElement).type);
        if (type === 'radio') {
          const picked = await h.evaluate<RadioPickResult, string>((el, answer) => {
            const radioEl = el as HTMLInputElement;
            const result: Partial<RadioPickResult> = { originalConnected: el.isConnected, originalId: radioEl.id, originalName: radioEl.name, wanted: '[REDACTED]' };
            const norm = (value: string) => value.toLowerCase().replace(/\s+/g, ' ').trim();
            const wanted = norm(answer);
            if (!wanted) return { ok: false, ...result, reason: 'empty wanted' };
            const getLabel = (radio: HTMLInputElement) => {
              const id = radio.id;
              let label = id ? (document.querySelector('label[for="' + CSS.escape(id) + '"]') as HTMLElement)?.textContent?.replace(/\s+/g, ' ').trim() || '' : '';
              if (!label) label = radio.closest('label')?.textContent?.replace(/\s+/g, ' ').trim() || '';
              if (!label) label = radio.getAttribute('aria-label') || '';
              if (!label) label = radio.value || '';
              return norm(label);
            };
            const radios = Array.from(document.getElementsByName(radioEl.name)).filter(
              (x): x is HTMLInputElement => (x as HTMLInputElement).type === 'radio',
            );
            result.radiosFound = radios.map((r) => ({ id: r.id, label: getLabel(r), checked: r.checked, connected: r.isConnected }));
            const positive = /^(ja|yes|true|1)$/i.test(wanted);
            const negative = /^(nej|no|false|0)$/i.test(wanted);
            for (const radio of radios) {
              const label = getLabel(radio);
              const shouldPick =
                label === wanted || label.includes(wanted) || wanted.includes(label) ||
                (positive && /^(ja|yes|true)$/i.test(label)) ||
                (negative && /^(nej|no|false|0)$/i.test(label));
              if (!shouldPick) continue;
              result.pickedId = radio.id;
              result.pickedBeforeClick = radio.checked;
              const targetSelector = `input[type="radio"][name="${CSS.escape(radioEl.name)}"][value="${CSS.escape(radio.value)}"]`;
              let target = document.querySelector(targetSelector) as HTMLInputElement | null;
              if (!target) target = radio;
              if (!target.checked) {
                const wrapper = target.closest('[data-action*="forms--inputs--boolean"], .choice-input-wrapper__choice, label') as HTMLElement | null;
                (wrapper ?? target).focus();
                (wrapper ?? target).click();
              }
              // Verify the real DOM state after the click/render rather than mutating properties.
              const verified = document.querySelector(targetSelector) as HTMLInputElement | null;
              if (verified && !verified.checked) {
                verified.checked = true;
                verified.dispatchEvent(new Event('input', { bubbles: true }));
                verified.dispatchEvent(new Event('change', { bubbles: true }));
              }
              const finalTarget = verified ?? target;
              result.pickedAfterClick = finalTarget.checked;
              result.pickedConnected = finalTarget.isConnected;
              return { ok: finalTarget.checked, ...result };
            }
            return { ok: false, ...result, reason: 'no match' };
          }, a.value).catch((err: unknown): RadioPickResult => ({ ok: false, error: String(err), wanted: '[REDACTED]' }));
          if (!picked.ok) {
            log.warn({ message: 'radio pick failed', metadata: { label, canonicalKey: a.canonicalKey, sourceId: a.sourceId, reason: picked.reason, error: picked.error } });
            throw new Error('radio_failed');
          }
          log.info({ message: 'radio pick succeeded', metadata: { label, canonicalKey: a.canonicalKey, sourceId: a.sourceId, pickedId: picked.pickedId ?? '', connected: picked.pickedConnected ?? false, checked: picked.pickedAfterClick ?? false } });
        } else if (type === 'hidden') {
          // Hidden terms/consent controls must be changed only through a
          // document-hash- and URL-bound TERMS_ACCEPT grant, not generic fill.
          throw new Error('hidden_field_requires_terms_grant');
        } else if (type === 'checkbox') {
          if (a.value && a.value.toLowerCase() !== 'false' && a.value !== '0') await h.check({ timeout: 4000 }).catch(() => {});
        } else {
          // fill() clears+types; fall back to human-paced typing for custom inputs.
          await h.fill(a.value, { timeout: 4000 }).catch(async () => {
            await humanType(h, a.value).catch(async () => {
              await h.evaluate((el, value) => {
                const target = el as HTMLInputElement | HTMLTextAreaElement;
                if ((el as HTMLElement).getAttribute('contenteditable') === 'true') {
                  (el as HTMLElement).textContent = value;
                } else {
                  target.value = value;
                }
                el.dispatchEvent(new Event('input', { bubbles: true }));
                el.dispatchEvent(new Event('change', { bubbles: true }));
              }, a.value);
            });
          });
        }
      }
      const identity = await h
        .evaluate((el) => ({ id: (el as HTMLElement).id, name: (el as HTMLInputElement).name || (el as Element).getAttribute('name') || '' }))
        .catch(() => ({ id: '', name: '' }));
      filled.push({
        name: field.name,
        label,
        value: a.value,
        sourceKind: a.sourceKind,
        sourceId: a.sourceId,
        canonicalKey: a.canonicalKey,
        domName: identity.name || undefined,
        domId: identity.id || undefined,
      });
    } catch (error) {
      const reason = (error instanceof Error && error.message === 'hidden_field_requires_terms_grant')
        ? 'terms_accept_grant_required'
        : 'fill_failed';
      if (field.required) missing.push({ label, name: field.name, reason, required: true });
    }
  }
  return { filled, missing };
}

// ── Reconcile radios/consent after page re-renders ─────────────────────────

/**
 * Re-apply radio and hidden-consent values after a page re-render (e.g. after CV
 * processing) has wiped programmatically set state. Uses fresh DOM queries so
 * stale handles from an earlier extraction don't matter.
 */
export async function reconcileRadiosAndConsent(page: Page, entries: FilledField[]): Promise<void> {
  await ensurePageNameShim(page).catch(() => {});
  const payload = entries.filter((e) => e.domName || e.domId);
  if (!payload.length) {
    log.info({ message: 'reconcileRadiosAndConsent: no entries with domName/domId' });
    return;
  }
  log.info({ message: 'reconcileRadiosAndConsent start', metadata: { count: payload.length } });
  const mismatches: string[] = [];
  await page.evaluate((data) => {
    const norm = (value: string) => value.toLowerCase().replace(/\s+/g, ' ').trim();
    const getLabel = (radio: HTMLInputElement) => {
      const id = radio.id;
      let label = id ? (document.querySelector('label[for="' + CSS.escape(id) + '"]') as HTMLElement)?.textContent?.replace(/\s+/g, ' ').trim() || '' : '';
      if (!label) label = radio.closest('label')?.textContent?.replace(/\s+/g, ' ').trim() || '';
      if (!label) label = radio.getAttribute('aria-label') || '';
      if (!label) label = radio.value || '';
      return norm(label);
    };
    const truthy = (value: string) => /^(true|yes|ja|1)$/i.test(value);
    for (const { domName, domId, value } of data) {
      const elById = domId ? document.getElementById(domId) as HTMLInputElement | null : null;
      const elByName = domName ? document.querySelector('input[name="' + domName.replace(/"/g, '\\"') + '"]') as HTMLInputElement | null : null;
      const el = elById || elByName;
      if (el) {
        if (el.type === 'hidden') {
          // Hidden consent/TERMS fields are owned by terms-handler via a grant.
          continue;
        }
        if (el.type === 'checkbox') {
          const shouldCheck = truthy(value);
          if (el.checked !== shouldCheck) {
            el.click();
          }
          continue;
        }
      }
      if (!domName) continue;
      const radios = Array.from(document.querySelectorAll(
        'input[type="radio"][name="' + domName.replace(/"/g, '\\"') + '"]'
      )).filter((x): x is HTMLInputElement => (x as HTMLInputElement).type === 'radio');
      if (!radios.length) continue;
      const wanted = norm(value);
      if (!wanted) continue;
      const positive = /^(ja|yes|true|1)$/i.test(wanted);
      const negative = /^(nej|no|false|0)$/i.test(wanted);
      for (const radio of radios) {
        const label = getLabel(radio);
        const shouldPick =
          label === wanted || label.includes(wanted) || wanted.includes(label) ||
          (positive && /^(ja|yes|true)$/i.test(label)) ||
          (negative && /^(nej|no|false|0)$/i.test(label));
        if (!shouldPick) {
          if (radio.checked) {
            radio.checked = false;
            radio.dispatchEvent(new Event('change', { bubbles: true }));
          }
          continue;
        }
        if (!radio.checked) {
          const wrapper = radio.closest('[data-action*="forms--inputs--boolean"], .choice-input-wrapper__choice, label') as HTMLElement | null;
          (wrapper ?? radio).click();
        }
      }
    }
  }, payload).catch((err) => {
    log.warn({ message: 'reconcileRadiosAndConsent failed', error: err instanceof Error ? err.message : String(err) });
  });
  // Verify the final DOM state for the reconciled controls.
  for (const { domName, domId, value, name } of payload) {
    const selector = domId
      ? ('#' + cssEscapeIdentifier(domId))
      : domName
        ? ('input[name="' + domName.replace(/"/g, '\\"') + '"]')
        : '';
    if (!selector) continue;
    const target = page.locator(selector).first();
    const count = await target.count().catch(() => 0);
    if (count === 0) continue;
    const type = await target.evaluate((el) => (el as HTMLInputElement).type).catch(() => 'unknown');
    if (type === 'hidden') continue;
    const truthy = /^(true|yes|ja|1)$/i.test(value);
    const actual = await target.isChecked().catch(() => false);
    if (actual !== truthy) {
      mismatches.push(name ?? domName ?? domId ?? 'unknown');
    }
  }
  if (mismatches.length) {
    log.warn({ message: 'reconcileRadiosAndConsent state mismatch', metadata: { mismatches } });
  } else {
    log.info({ message: 'reconcileRadiosAndConsent done' });
  }
}

// ── Action clicking ────────────────────────────────────────────────────────

export async function clickAction(
  page: Page,
  labels: string[],
  broker: BrowserActionBroker,
  purpose: NonNullable<ProposedBrowserAction['purpose']>,
): Promise<boolean> {
  const h = await findAction(page, labels);
  if (!h) {
    log.warn({ message: 'clickAction no element', metadata: { labels, purpose } });
    return false;
  }
  const metadata = await h.evaluate((element) => {
    const html = element as HTMLElement;
    const input = element as HTMLInputElement;
    const tag = html.tagName.toLowerCase();
    const type = (input.type || html.getAttribute('type') || '').toLowerCase();
    const form = input.form ?? html.closest('form');
    const scope = form ?? document.body;
    const label = [
      html.innerText,
      html.textContent,
      html.getAttribute('aria-label'),
      html.getAttribute('title'),
      input.value,
    ].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim().slice(0, 500);
    return {
      label,
      insideForm: Boolean(form),
      isFormSubmit: Boolean(form && (
        (tag === 'button' && (!type || type === 'submit'))
        || (tag === 'input' && (type === 'submit' || type === 'image'))
      )),
      hasPassword: Boolean(scope?.querySelector('input[type="password"]')),
      hasEmail: Boolean(scope?.querySelector('input[type="email"], input[name*="mail" i]')),
      hasApplicationControl: Boolean(scope?.querySelector(
        'input[type="file"], textarea, [name*="cover" i], [id*="cover" i], [name*="resume" i], [name*="cv" i]',
      )),
      hasVerificationControl: Boolean(scope?.querySelector(
        'input[autocomplete="one-time-code"], input[name*="otp" i], input[id*="otp" i], input[name*="code" i], input[id*="code" i], input[name*="verif" i], input[id*="verif" i]',
      )),
      hasStepIndicator: Boolean(
        scope?.closest?.('[role="progressbar"], [aria-current="step"], [data-step], [data-testid*="step" i], ol[class*="step" i], ul[class*="step" i]'),
      ),
    };
  }).catch(() => null);
  if (!metadata) return false;
  const authorization = await broker.authorize({
    kind: 'CLICK',
    currentUrl: page.url(),
    description: metadata.label,
    insideForm: metadata.insideForm,
    isFormSubmit: metadata.isFormSubmit,
    hasPassword: metadata.hasPassword,
    hasEmail: metadata.hasEmail,
    hasApplicationControl: metadata.hasApplicationControl,
    hasVerificationControl: metadata.hasVerificationControl,
    hasStepIndicator: metadata.hasStepIndicator,
    purpose,
  });
  if (authorization === 'DENY') {
    log.warn({ message: 'clickAction DENIED', metadata: { label: metadata.label, isFormSubmit: metadata.isFormSubmit, hasStepIndicator: metadata.hasStepIndicator, purpose } });
    return false;
  }
  if (authorization === 'HOST_HANDLED'
    && !['PORTAL_LOGIN', 'OPEN_PORTAL_ACCOUNT', 'VERIFICATION', 'COOKIE_PREFERENCE'].includes(purpose)) {
    // HOST_HANDLED is not a generic approval. Legal consent, account creation,
    // credentials and other side effects must stay inside their dedicated host
    // executors, where the matching one-shot grant is consumed.
    log.warn({ message: 'clickAction deferred to dedicated host executor', metadata: { label: metadata.label, purpose } });
    return false;
  }
  await h.scrollIntoViewIfNeeded({ timeout: 4000 }).catch(() => {});
  // One dispatch attempt only. If navigation destroys the execution context,
  // the action is still treated as dispatched so callers never retry a
  // potentially state-changing control in the same phase.
  const clickResult = await h.evaluate((el) => (el as HTMLElement).click()).catch((err) => err instanceof Error ? err.message : String(err));
  if (typeof clickResult === 'string') {
    log.warn({ message: 'click dispatch failed', metadata: { label: metadata.label }, error: clickResult });
  } else {
    log.info({ message: 'click dispatched', metadata: { label: metadata.label, isFormSubmit: metadata.isFormSubmit } });
  }
  return true;
}

export async function bodyText(page: Page): Promise<string> {
  return page.locator('body').innerText({ timeout: 3000 }).catch(() => '');
}

// ── Selector-based filling ─────────────────────────────────────────────────

export async function fillVisible(root: Page | Frame, selectors: string[], value: string, options?: { all?: boolean }): Promise<number> {
  if (!value) return 0;
  let filled = 0;
  for (const selector of selectors) {
    const loc = root.locator(selector);
    const count = await loc.count().catch(() => 0);
    for (let i = 0; i < count; i++) {
      const field = loc.nth(i);
      const usable = await field.evaluate((el) => {
        const e = el as HTMLInputElement | HTMLTextAreaElement;
        const style = window.getComputedStyle(e);
        const rect = e.getBoundingClientRect();
        return !e.disabled && rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
      }).catch(() => false);
      if (!usable) continue;
      await field.fill(value, { timeout: 4000 }).catch(async () => {
        await field.click({ timeout: 3000 }).catch(() => {});
        await field.type(value, { delay: 55 }).catch(async () => {
          await field.evaluate((el, v) => {
            (el as HTMLInputElement | HTMLTextAreaElement).value = v;
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
          }, value);
        });
      });
      filled++;
      if (!options?.all) return filled;
    }
  }
  return filled;
}

export async function fillVisibleEverywhere(page: Page, selectors: string[], value: string, options?: { all?: boolean }): Promise<number> {
  let filled = 0;
  for (const root of pageRoots(page)) {
    const count = await fillVisible(root, selectors, value, options);
    filled += count;
    if (count > 0 && !options?.all) return filled;
  }
  return filled;
}

// ── Auth field filling ─────────────────────────────────────────────────────

export async function fillAuthBySemanticLabel(page: Page, args: {
  email: string;
  password: string;
  phone: string;
  fullName: string;
  firstName: string;
  lastName: string;
}): Promise<number> {
  const all = await Promise.all(pageRoots(page).map((root) => root.evaluate((data) => {
    const text = (node: Element | null) => node?.textContent?.replace(/\s+/g, ' ').trim() || '';
    const visible = (el: Element) => {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
    };
    const labelFor = (el: Element) => {
      const e = el as HTMLInputElement;
      return [
        e.getAttribute('aria-label') || '',
        e.getAttribute('placeholder') || '',
        e.getAttribute('autocomplete') || '',
        e.getAttribute('name') || '',
        e.id || '',
        e.id ? text(document.querySelector('label[for="' + CSS.escape(e.id) + '"]')) : '',
        text(e.closest('label')),
        text(e.closest('.field, .form-group, .form-field, .form-row, fieldset, div')),
      ].filter(Boolean).join(' ').toLowerCase();
    };
    const setValue = (el: HTMLInputElement | HTMLTextAreaElement, value: string) => {
      if (!value || String(el.value || '').trim()) return false;
      el.value = value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    };
    let filled = 0;
    for (const el of Array.from(document.querySelectorAll('input, textarea')) as Array<HTMLInputElement | HTMLTextAreaElement>) {
      if (!visible(el) || el.disabled) continue;
      const type = ((el as HTMLInputElement).type || el.tagName).toLowerCase();
      if (['hidden', 'submit', 'button', 'image', 'reset', 'file', 'checkbox', 'radio'].includes(type)) continue;
      const label = labelFor(el);
      if (type === 'email' || /e-?post|email|mail/.test(label)) {
        if (setValue(el, data.email)) filled++;
      } else if (type === 'password' || /lösenord|losenord|password/.test(label)) {
        if (setValue(el, data.password)) filled++;
      } else if (/förnamn|fornamn|first name|given-name|given name/.test(label)) {
        if (setValue(el, data.firstName)) filled++;
      } else if (/efternamn|last name|family-name|family name|surname/.test(label)) {
        if (setValue(el, data.lastName)) filled++;
      } else if (/full.?name|namn|name/.test(label)) {
        if (setValue(el, data.fullName)) filled++;
      } else if (type === 'tel' || /telefon|\bmobil|phone|mobile|\btel\b|contact number|mobilnummer/.test(label)) {
        if (setValue(el, data.phone)) filled++;
      }
    }
    return filled;
  }, args).catch(() => 0)));
  return all.reduce((sum, count) => sum + count, 0);
}

export async function visiblePasswordCount(page: Page): Promise<number> {
  const counts = await Promise.all(pageRoots(page).map((root) =>
    root.locator('input[type=password]:visible').count().catch(() => 0),
  ));
  return counts.reduce((sum, count) => sum + count, 0);
}

export async function visibleAuthFieldSnapshot(page: Page): Promise<{ email: number; password: number; total: number }> {
  const snapshots = await Promise.all(pageRoots(page).map((root) =>
    root.evaluate(() => {
      const visible = (el: Element) => {
        const rect = el.getBoundingClientRect();
        const style = window.getComputedStyle(el);
        return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
      };
      let email = 0;
      let password = 0;
      let total = 0;
      for (const el of Array.from(document.querySelectorAll('input, textarea')) as Array<HTMLInputElement | HTMLTextAreaElement>) {
        if (!visible(el) || el.disabled) continue;
        const type = ((el as HTMLInputElement).type || el.tagName).toLowerCase();
        if (['hidden', 'submit', 'button', 'image', 'reset', 'file', 'checkbox', 'radio'].includes(type)) continue;
        total++;
        const label = [
          el.getAttribute('aria-label') || '',
          el.getAttribute('placeholder') || '',
          el.getAttribute('name') || '',
          el.id || '',
          el.getAttribute('autocomplete') || '',
        ].join(' ').toLowerCase();
        if (type === 'email' || /e-?post|email|mail/.test(label)) email++;
        if (type === 'password' || /lösenord|losenord|password/.test(label)) password++;
      }
      return { email, password, total };
    }).catch(() => ({ email: 0, password: 0, total: 0 })),
  ));
  return snapshots.reduce((sum, item) => ({
    email: sum.email + item.email,
    password: sum.password + item.password,
    total: sum.total + item.total,
  }), { email: 0, password: 0, total: 0 });
}

export async function looksLikeCreateAccountForm(page: Page): Promise<boolean> {
  if ((await visiblePasswordCount(page)) >= 2) return true;
  const counts = await Promise.all(pageRoots(page).map((root) =>
    root.locator('button, a, input[type=submit], input[type=button], [role=button]').evaluateAll((nodes) =>
      nodes.filter((node) => {
        const el = node as HTMLElement;
        const input = node as HTMLInputElement;
        const label = [
          el.innerText,
          el.textContent,
          el.getAttribute('aria-label'),
          el.getAttribute('title'),
          input.value,
        ].filter(Boolean).join(' ').toLowerCase();
        return /create account|sign up|register|registrera|skapa konto|skapa profil|new account|nytt konto/.test(label);
      }).length,
    ).catch(() => 0),
  ));
  return counts.some((count) => count > 0);
}

export async function fillRemainingAuthFields(page: Page, args: { email: string; fullName: string; phone: string }): Promise<number> {
  let filled = 0;
  for (const root of pageRoots(page)) {
    const fields = await root.$$('input, textarea');
    for (const field of fields) {
      const meta = await field.evaluate((el) => {
        const e = el as HTMLInputElement | HTMLTextAreaElement;
        const text = (node: Element | null) => node?.textContent?.replace(/\s+/g, ' ').trim() || '';
        const rect = e.getBoundingClientRect();
        const style = window.getComputedStyle(e);
        const visible = rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
        const idLabel = e.id ? text(document.querySelector(`label[for="${CSS.escape(e.id)}"]`)) : '';
        const label = [
          e.getAttribute('aria-label') || '',
          e.getAttribute('placeholder') || '',
          e.getAttribute('name') || '',
          e.id || '',
          idLabel,
          text(e.closest('label')),
          text(e.closest('.field, .form-group, .form-field, .form-row, fieldset, div')),
        ].filter(Boolean).join(' ').toLowerCase();
        return {
          visible,
          disabled: e.disabled,
          type: ((e as HTMLInputElement).type || e.tagName).toLowerCase(),
          value: String(e.value || '').trim(),
          required: e.required || e.getAttribute('aria-required') === 'true',
          checked: (e as HTMLInputElement).checked === true,
          label,
        };
      }).catch(() => null);
      if (!meta || !meta.visible || meta.disabled) continue;
      if (meta.type === 'checkbox') {
        const marketing = /newsletter|nyhetsbrev|marketing|erbjudanden|kampanj/.test(meta.label);
        // This generic helper never performs affirmative legal consent.
        // TERMS_ACCEPT owns that one-use side effect; marketing is always off.
        if (marketing && meta.checked) await field.uncheck({ timeout: 3000 }).catch(() => {});
        continue;
      }
      if (['hidden', 'submit', 'button', 'image', 'reset', 'file', 'radio', 'password'].includes(meta.type)) continue;
      if (meta.value || !meta.required) continue;
      const value = /e-?post|email|mail/.test(meta.label)
        ? args.email
        : /telefon|\bmobil|phone|mobile|\btel\b|contact number|mobilnummer/.test(meta.label)
          ? args.phone
        : /namn|name/.test(meta.label)
          ? args.fullName
          : '';
      if (!value) continue;
      await field.fill(value, { timeout: 3000 }).catch(async () => {
        await field.evaluate((el, v) => {
          (el as HTMLInputElement | HTMLTextAreaElement).value = v;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        }, value).catch(() => {});
      });
      filled++;
    }
  }
  return filled;
}

export async function forceFillRequiredAuthDom(page: Page, args: { email: string; fullName: string; phone: string }): Promise<number> {
  const all = await Promise.all(pageRoots(page).map((root) => root.evaluate((data) => {
    let filled = 0;
    const fire = (el: Element) => {
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    };
    for (const node of Array.from(document.querySelectorAll('input, textarea'))) {
      const el = node as HTMLInputElement | HTMLTextAreaElement;
      const type = ((el as HTMLInputElement).type || el.tagName).toLowerCase();
      if (['hidden', 'submit', 'button', 'image', 'reset', 'file', 'radio', 'password'].includes(type)) continue;
      if (type === 'checkbox') {
        // Terms/consent are side effects and require their own grant.
        continue;
      }
      if (!(el.required || el.getAttribute('aria-required') === 'true') || String(el.value || '').trim()) continue;
      const label = [
        el.getAttribute('aria-label') || '',
        el.getAttribute('placeholder') || '',
        el.getAttribute('name') || '',
        el.id || '',
        el.getAttribute('autocomplete') || '',
      ].join(' ').toLowerCase();
      const value = /e-?post|email|mail/.test(label)
        ? data.email
        : /telefon|\bmobil|phone|mobile|\btel\b|contact number|mobilnummer/.test(label)
          ? data.phone
          : /namn|name/.test(label)
            ? data.fullName
            : '';
      if (!value) continue;
      el.value = value;
      fire(el);
      filled++;
    }
    return filled;
  }, args).catch(() => 0)));
  return all.reduce((sum, count) => sum + count, 0);
}

export async function fillRequiredAuthByLocator(page: Page, args: { email: string; fullName: string; phone: string }): Promise<number> {
  let filled = 0;
  for (const root of pageRoots(page)) {
    const fields = root.locator('input:visible:required:not([type="password"]):not([type="checkbox"]):not([type="radio"]):not([type="file"]), textarea:visible:required');
    const count = await fields.count().catch(() => 0);
    for (let i = 0; i < count; i++) {
      const field = fields.nth(i);
      const current = await field.inputValue().catch(() => '');
      if (current.trim()) continue;
      const meta = await field.evaluate((el) => {
        const e = el as HTMLInputElement | HTMLTextAreaElement;
        const text = (node: Element | null) => node?.textContent?.replace(/\s+/g, ' ').trim() || '';
        return [
          e.getAttribute('aria-label') || '',
          e.getAttribute('placeholder') || '',
          e.getAttribute('name') || '',
          e.id || '',
          e.id ? text(document.querySelector(`label[for="${CSS.escape(e.id)}"]`)) : '',
          text(e.closest('label')),
          text(e.closest('.field, .form-group, .form-field, .form-row, fieldset, div')),
        ].filter(Boolean).join(' ').toLowerCase();
      }).catch(() => '');
      const value = /e-?post|email|mail/.test(meta)
        ? args.email
        : /telefon|\bmobil|phone|mobile|\btel\b|contact number|mobilnummer/.test(meta)
          ? args.phone
        : /namn|name/.test(meta)
          ? args.fullName
          : '';
      if (!value) continue;
      await field.fill(value, { timeout: 3000 }).catch(async () => {
        await field.evaluate((el, v) => {
          (el as HTMLInputElement | HTMLTextAreaElement).value = v;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        }, value).catch(() => {});
      });
      filled++;
    }
  }
  return filled;
}

// ── Autonomous option selection ────────────────────────────────────────────

export async function selectAutonomousOptions(root: Page | Frame): Promise<number> {
  void root;
  return 0;
}

export async function checkAutonomousRadios(root: Page | Frame): Promise<number> {
  void root;
  return 0;
}

export async function fillCommonApplicationAnswers(root: Page | Frame): Promise<number> {
  void root;
  return 0;
}

// ── Label-based filling ────────────────────────────────────────────────────

/**
 * Fill still-empty required text inputs by their VISIBLE LABEL (not just HTML
 * attributes) using the candidate's real data. Portals like Oniverse label a field
 * "EFTERNAMN" but give the input a non-English name/id, so attribute selectors miss
 * it — this catches those. Grounded only in real name/email (never fabricated).
 */
export async function fillLabeledText(
  root: Page | Frame,
  data: { firstName: string; lastName: string; fullName: string; email: string; phone: string; profile: Record<string, string> },
): Promise<number> {
  return root
    .evaluate((d) => {
      const norm = (v: string) => (v || '').toLowerCase().replace(/\s+/g, ' ').trim();
      const text = (n: Element | null) => n?.textContent?.replace(/\s+/g, ' ').trim() || '';
      const setValue = (el: HTMLInputElement, val: string) => {
        if (!val) return false;
        const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')?.set;
        if (setter) setter.call(el, val); else el.value = val;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        el.dispatchEvent(new Event('blur', { bubbles: true }));
        return true;
      };
      let filled = 0;
      for (const el of Array.from(document.querySelectorAll('input, textarea')) as HTMLInputElement[]) {
        const type = (el.tagName.toLowerCase() === 'textarea' ? 'text' : el.type || 'text').toLowerCase();
        if (['hidden', 'submit', 'button', 'checkbox', 'radio', 'file', 'password'].includes(type)) continue;
        const rect = el.getBoundingClientRect();
        const style = window.getComputedStyle(el);
        if (rect.width <= 0 || rect.height <= 0 || style.visibility === 'hidden' || style.display === 'none' || el.disabled) continue;
        if (el.value && el.value.trim()) continue; // already filled — don't overwrite
        const label = norm([
          el.getAttribute('aria-label') || '',
          el.getAttribute('placeholder') || '',
          el.id ? text(document.querySelector('label[for="' + CSS.escape(el.id) + '"]')) : '',
          text(el.closest('label')),
          text(el.closest('.field, .form-group, .form-field, .form-row, div')),
          el.getAttribute('name') || '',
          el.id || '',
        ].join(' '));
        let val = '';
        if (/efternamn|last ?name|surname|family ?name|cognome|nachname|apellido/.test(label)) val = d.lastName;
        else if (/förnamn|fornamn|first ?name|given ?name|\bnome\b|vorname|nombre/.test(label)) val = d.firstName;
        else if (/full ?name|fullständigt|hela namnet|ditt namn/.test(label) || (/\bnamn\b|\bname\b/.test(label) && !/användar|user|company|företag|referen|kontakt.*person/.test(label))) val = d.fullName;
        else if (type === 'email' || /e-?post|e-?mail|email/.test(label)) val = d.email;
        else if (d.phone && (type === 'tel' || /telefon|\bmobil|phone|mobile|\btel\b|contact number|mobilnummer/.test(label))) val = d.phone;
        // Fill from the user's Application Info map by matching the field label.
        if (!val) {
          const KEYMAP: Record<string, RegExp> = {
            address: /adress|gatuadress|\bstreet\b/,
            postal_code: /postnummer|postnr|postal|\bzip\b|post ?code/,
            city: /\bort\b|\bstad\b|\bcity\b|\btown\b|hemort/,
            municipality: /kommun|municipality/,
            county: /\blän\b|region|county/,
            country: /\bland\b|\bcountry\b|nationalitet/,
            date_of_birth: /födelsedatum|fodelsedatum|birth ?date|date of birth|\bdob\b/,
            personal_number: /personnummer|personal identity|national id|\bssn\b/,
            citizenship: /medborgarskap|citizenship/,
            work_authorization: /arbetstillstånd|rätt att arbeta|work permit|right to work|eligible to work/,
            salary_expectation: /löneanspråk|\blön\b|\bsalary\b|ersättning|compensation|pay expectation/,
            availability: /tillgänglig|startdatum|start ?date|available/,
            notice_period: /uppsägningstid|notice period/,
            linkedin: /linkedin/,
            portfolio: /portfolio|hemsida|website|webbsida/,
            github: /github/,
            driving_license: /körkort|driving licen|driver.?s licen/,
            previously_employed: /arbetat (här|hos oss) tidigare|tidigare anställd|previously (worked|employed)/,
            criminal_record: /belastningsregist|brottsregist|criminal record|felony|dömd för/,
            background_check: /bakgrundskontroll|background check/,
            sponsorship: /sponsring|sponsorship|visa sponsor/,
            education_level: /utbildningsnivå|education level|highest education/,
            degree: /examen|\bdegree\b|program/,
            school: /skola|universitet|university|school/,
            graduation_year: /examensår|graduation year|year graduated/,
            experience_years: /år.*erfarenhet|years.*experience|experience.*years/,
            reference: /referens|\breference\b/,
          };
          for (const [k, re] of Object.entries(KEYMAP)) {
            if (d.profile[k] && re.test(label)) { val = d.profile[k]; break; }
          }
          if (!val) {
            for (const [k, v] of Object.entries(d.profile)) {
              const words = k.replace(/_/g, ' ');
              if (v && words.length > 2 && label.includes(words)) { val = v; break; }
            }
          }
        }
        if (val && setValue(el, val)) filled++;
      }
      return filled;
    }, data)
    .catch(() => 0);
}

// ── Eligibility choices ────────────────────────────────────────────────────

/** Compatibility export. Eligibility is candidate truth, never a safe default. */
export async function clickEligibilityChoices(root: Page | Frame, profile: Record<string, string>): Promise<number> {
  void root;
  void profile;
  return 0;
}

// ── Profile-based select options ───────────────────────────────────────────

export async function selectProfileOptions(root: Page | Frame, profile: Record<string, string>): Promise<number> {
  return root.evaluate((profileMap) => {
    const norm = (value: string) => (value || '').toLowerCase().replace(/\s+/g, ' ').trim();
    const text = (node: Element | null) => node?.textContent?.replace(/\s+/g, ' ').trim() || '';
    const keyMap: Record<string, RegExp> = {
      city: /\bort\b|\bstad\b|\bcity\b|\btown\b|hemort/,
      municipality: /kommun|municipality/,
      county: /\blän\b|region|county/,
      country: /\bland\b|\bcountry\b|nationalitet/,
      citizenship: /medborgarskap|citizenship/,
      work_authorization: /arbetstillstånd|rätt att arbeta|work permit|right to work|eligible to work/,
      salary_expectation: /löneanspråk|\blön\b|\bsalary\b|ersättning|compensation|pay expectation/,
      availability: /tillgänglig|startdatum|start ?date|available/,
      notice_period: /uppsägningstid|notice period/,
      driving_license: /körkort|driving licen|driver.?s licen/,
      education_level: /utbildningsnivå|education level|highest education/,
      degree: /examen|\bdegree\b|program/,
      school: /skola|universitet|university|school/,
      graduation_year: /examensår|graduation year|year graduated/,
      experience_years: /år.*erfarenhet|years.*experience|experience.*years/,
    };
    const profileAnswer = (label: string) => {
      for (const [key, re] of Object.entries(keyMap)) {
        const value = profileMap[key];
        if (value && re.test(label)) return value;
      }
      for (const [key, value] of Object.entries(profileMap)) {
        const words = key.replace(/_/g, ' ');
        if (value && words.length > 2 && label.includes(words)) return value;
      }
      return '';
    };
    let selected = 0;
    for (const select of Array.from(document.querySelectorAll('select')) as HTMLSelectElement[]) {
      const rect = select.getBoundingClientRect();
      const style = window.getComputedStyle(select);
      if (select.disabled || rect.width <= 0 || rect.height <= 0 || style.visibility === 'hidden' || style.display === 'none') continue;
      if (select.value && !/^(choose|select|välj|--)/i.test(select.selectedOptions[0]?.textContent || '')) continue;
      const label = norm([
        select.getAttribute('aria-label') || '',
        select.id ? text(document.querySelector(`label[for="${CSS.escape(select.id)}"]`)) : '',
        text(select.closest('label')),
        text(select.closest('.field, .form-group, .form-field, .form-row, fieldset, div')),
        select.name || '',
        select.id || '',
      ].join(' '));
      const wanted = norm(profileAnswer(label));
      if (!wanted) continue;
      const option = Array.from(select.options).find((o) => {
        if (!o.value || o.disabled || /^(choose|select|välj|--)/i.test(o.textContent || '')) return false;
        const haystack = norm(`${o.text} ${o.value}`);
        return haystack === wanted || haystack.includes(wanted) || wanted.includes(haystack);
      });
      if (!option) continue;
      select.value = option.value;
      select.dispatchEvent(new Event('input', { bubbles: true }));
      select.dispatchEvent(new Event('change', { bubbles: true }));
      selected++;
    }
    return selected;
  }, profile).catch(() => 0);
}

// ── Autonomous DOM sweep ───────────────────────────────────────────────────

export async function autonomousDomSweep(page: Page, item: QueueItem): Promise<number> {
  // Broad selector sweeps cannot prove which semantic field they are touching
  // (for example, `*email*` may be an employer or reference address). All
  // candidate writes must instead use the extracted handle + freshly grounded
  // FieldAnswer path in fill(). Keep this compatibility hook inert.
  void page;
  void item;
  return 0;
}

// ── Safe option / best-effort answers ──────────────────────────────────────

export function safeOption(options: string[] | undefined, patterns: RegExp[]): string {
  const usable = (options ?? []).filter((option) => option && !/^(choose|select|välj|--)/i.test(option.trim()));
  return usable.find((option) => patterns.some((pattern) => pattern.test(option))) ?? '';
}

export function localBestEffortAnswers(item: QueueItem, fields: RawField[]): FieldAnswer[] {
  const email = item.applyAccount?.email?.trim() ?? '';
  const password = item.applyAccount?.password?.trim() ?? '';
  const transient = item.transientAnswers ?? {};
  const verificationAnswer = Object.values(transient).find((value) => /\d{4,8}|https?:\/\//i.test(value)) ?? '';
  const { fullName, firstName, lastName } = splitName(item.applyAccount?.name, email);
  return fields.map((field) => {
    const label = `${field.label ?? ''} ${field.name ?? ''}`.toLowerCase();
    const type = (field.type ?? '').toLowerCase();
    const optionsText = (field.options ?? []).join(' ').toLowerCase();
    const answer = (value: string, confident = true, reason = 'local_best_effort'): FieldAnswer => {
      const sourceKind: FieldAnswer['sourceKind'] | undefined =
        reason === 'apply_account_password'
          ? 'HOST_CREDENTIAL'
          : reason === 'decline_marketing'
            ? 'HOST_POLICY'
            : reason.startsWith('waitpoint_transient_')
              ? 'TASK_TRANSIENT'
              : reason.startsWith('candidate_')
                ? 'VERIFIED_FACT'
                : undefined;
      return {
        name: field.name,
        value,
        confident,
        reason,
        ...(sourceKind ? { sourceKind, canonicalKey: reason } : {}),
      };
    };

    if (
      /reference|referens|manager|chef|supervisor|emergency|nödkontakt|nodkontakt|recruiter|rekryterare|contact person|kontaktperson/.test(label) ||
      /(company|employer|arbetsgivare|school|university|skola|universitet|organization|organisation)[ _-]*(name|email|e-?mail|phone|contact|namn|epost|telefon|kontakt)/.test(label)
    ) {
      return answer('', false, 'verified_third_party_contact_fact_required');
    }
    if (email && (type === 'email' || /e-?post|e-?mail|email|mailadress/.test(label))) return answer(email, true, 'candidate_email');
    if (verificationAnswer && /verification|verifiering|bekräftelse|engångs|one.?time|2fa|mfa|\bkod\b|\bcode\b/.test(label)) {
      return answer(verificationAnswer, true, 'waitpoint_transient_verification_answer');
    }
    if (password && type === 'password') return answer(password, true, 'apply_account_password');
    if (firstName && /förnamn|fornamn|first name|given name/.test(label)) return answer(firstName, true, 'candidate_first_name');
    if (lastName && /efternamn|last name|surname|family name/.test(label)) return answer(lastName, true, 'candidate_last_name');
    if (fullName && /namn|name|fullständigt namn|fullstandigt namn/.test(label) && !/förnamn|fornamn|efternamn|first|last|surname/.test(label)) {
      return answer(fullName, true, 'candidate_full_name');
    }
    if ((type === 'checkbox' || type === 'radio') && /terms|privacy|gdpr|consent|villkor|integritet|personuppgift|samtycke|policy/.test(label)) {
      return answer('', false, 'terms_grant_required');
    }
    if ((type === 'checkbox' || type === 'radio') && /newsletter|nyhetsbrev|marketing|erbjudanden|kampanj/.test(label)) {
      return answer('false', true, 'decline_marketing');
    }
    if (/salary|lön|lon|ersättning|compensation|pay expectation/.test(label)) {
      return answer('', false, 'verified_salary_fact_required');
    }
    if (/start|available|availability|tillgänglig|tillganglig|börja|borja|notice|uppsägning|uppsagning/.test(label)) {
      return answer('', false, 'verified_availability_fact_required');
    }
    if (/source|heard|hittade|kanal|referrer|var såg|var sag/.test(label)) {
      return answer('', false, 'verified_application_source_required');
    }
    if (/work authorization|right to work|arbetstillstånd|arbetstillstand|rätt att arbeta|ratt att arbeta/.test(label)) {
      return answer('', false, 'verified_work_authorization_fact_required');
    }
    if (/language|språk|sprak/.test(label)) {
      return answer('', false, 'verified_language_fact_required');
    }
    void optionsText;
    if (type === 'textarea' && /motivation|cover letter|personligt brev|why|varför|varfor|beskriv|describe|summary/.test(label)) {
      return answer('', false, 'grounded_document_or_verified_answer_required');
    }
    return answer('', false, 'unknown_truthful_answer');
  });
}

export function mergeGroundedAnswers(
  primary: FieldAnswer[],
  hostLocal: FieldAnswer[],
): FieldAnswer[] {
  const localByName = new Map(hostLocal.map((answer) => [answer.name, answer]));
  return primary.map((answer) => {
    if (answer.confident && answer.value !== '') return answer;
    const local = localByName.get(answer.name);
    return local?.confident && local.value !== '' ? local : answer;
  });
}

/**
 * Gate used immediately after mapping and before fill()/sweep/Stagehand. A
 * required field without a grounded host answer must become a task-bound
 * waitpoint; no partial DOM write is allowed first. An existing page value is
 * never authority because portals may preselect defaults or retain stale state.
 */
export function missingRequiredBeforeDom(
  fields: RawField[],
  answers: FieldAnswer[],
): MissingField[] {
  const byName = new Map(answers.map((answer) => [answer.name, answer]));
  return fields.flatMap((field) => {
    const answer = byName.get(field.name);
    if (answer?.confident && answer.value !== '') return [];
    const current = String(field.value ?? '').trim();
    const meaningfulCurrent = current !== '' &&
      !/^(false|0|choose|select|välj|valj|--|none|not selected)$/i.test(current);
    if (!field.required && !meaningfulCurrent) return [];
    return [{
      label: field.label || field.name,
      name: field.name,
      reason: meaningfulCurrent
        ? 'untrusted_prefilled_value_requires_verified_answer'
        : answer?.reason || 'verified_candidate_fact_required',
      required: Boolean(field.required),
    }];
  });
}

export function summarizeFilled(fields: FilledField[]): string | undefined {
  if (!fields.length) return undefined;
  return fields
    .slice(0, 6)
    .map((field) => field.label.replace(/\s+/g, ' ').trim().slice(0, 70))
    .filter(Boolean)
    .join(' · ');
}

// ── Aggressive autofill ────────────────────────────────────────────────────

export async function aggressiveAutofillRequired(page: Page): Promise<FilledField[]> {
  // Kept as a compatibility export for callers/tests. Blind required-field
  // autofill is forbidden: only verified mapped values may reach the DOM.
  void page;
  return [];
}

// ── Missing required fields ────────────────────────────────────────────────

export async function requiredStillMissing(page: Page): Promise<MissingField[]> {
  const all = await Promise.all(pageRoots(page).map((root) => root.evaluate(String.raw`(() => {
    const text = (node) => node?.textContent?.replace(/\s+/g, ' ').trim() || '';
    const visible = (el) => {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none' && parseFloat(style.opacity) > 0 && style.pointerEvents !== 'none' && el.getAttribute('aria-hidden') !== 'true';
    };
    // Name/id (e.g. "radio_40806") is a technical identifier, not a question —
    // it must never be presented to the user as if it were one. Only fall back
    // to it when every readable source is empty, and never CONCATENATE it onto
    // real text (that produced chips like "Ja Ja radio_40806" in the profile UI).
    const labelFor = (el) => {
      const e = el;
      const readable = [
        e.getAttribute('aria-label') || '',
        e.id ? text(document.querySelector('label[for="' + CSS.escape(e.id) + '"]')) : '',
        text(e.closest('label')),
        text(e.closest('.field, .form-group, .form-field, .form-row, fieldset, div')),
      ].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim().slice(0, 180);
      return readable || e.name || e.id || '';
    };
    // The question for a radio GROUP lives outside any single option's own
    // label ("Ja"/"Nej") — look for a legend/heading, then fall back to the
    // group container's text with every option's own text subtracted out.
    const radioGroupQuestion = (name) => {
      if (!name) return '';
      const radios = Array.from(document.querySelectorAll('input[type="radio"][name="' + CSS.escape(name) + '"]'));
      if (!radios.length) return '';
      const first = radios[0];
      const container = first.closest('fieldset')
        || first.closest('[role="group"], .field, .form-group, .form-field, .form-row')
        || first.parentElement;
      const legend = container ? text(container.querySelector('legend, [role="heading"], .question, .label, .M7eMe')) : '';
      if (legend) return legend;
      if (!container) return '';
      let leftover = text(container);
      for (const radio of radios) {
        const optionText = [
          radio.getAttribute('aria-label') || '',
          radio.id ? text(document.querySelector('label[for="' + CSS.escape(radio.id) + '"]')) : '',
          text(radio.closest('label')),
        ].filter(Boolean).join(' ').trim();
        if (optionText) leftover = leftover.replace(optionText, '');
      }
      return leftover.replace(/Obligatorisk|Required/gi, '').replace(/\s+/g, ' ').trim();
    };
    const missing = [];
    const elements = Array.from(document.querySelectorAll('input, textarea, select, [contenteditable="true"]'));
    const radioGroups = new Set();
    for (const el of elements) {
      if (!visible(el) || el.disabled) continue;
      const type = (el.type || el.tagName).toLowerCase();
      if (['hidden', 'submit', 'button', 'image', 'reset', 'file'].includes(type)) continue;
      const label = labelFor(el);
      const required = el.required || el.getAttribute('aria-required') === 'true' || /\*/.test(label);
      if (!required) continue;
      if (type === 'radio') {
        const key = el.name || el.id;
        if (radioGroups.has(key)) continue;
        radioGroups.add(key);
        const checked = Array.from(document.querySelectorAll('input[type="radio"][name="' + CSS.escape(el.name || '') + '"]')).some((radio) => radio.checked);
        if (!checked) {
          const question = radioGroupQuestion(key) || label;
          missing.push({ label: question.slice(0, 180), name: key, reason: 'required_radio_empty', required: true });
        }
      } else if (type === 'checkbox') {
        const lower = label.toLowerCase();
        if (!el.checked && !/newsletter|marketing|nyhetsbrev|erbjudanden|kampanj/.test(lower)) {
          missing.push({ label, name: el.name || el.id, reason: 'required_checkbox_empty', required: true });
        }
      } else if (!String(el.value || '').trim()) {
        missing.push({ label, name: el.name || el.id, reason: 'required_empty', required: true });
      }
    }
    for (const group of Array.from(document.querySelectorAll('[role="radiogroup"], [role="list"]'))) {
      // Some accessibility containers have a zero-sized bounding box while
      // their option controls are visible. Judge visibility from the controls,
      // otherwise required ARIA questions disappear from the missing-field gate.
      const controls = Array.from(group.querySelectorAll('[role="radio"], [role="checkbox"]')).filter(visible);
      if (!controls.length) continue;
      const roles = new Set(controls.map((control) => control.getAttribute('role')));
      if (roles.size !== 1) continue;
      const container = group.closest('[role="listitem"], fieldset, .field, .form-group, .form-field, .form-row') || group.parentElement;
      const required = group.getAttribute('aria-required') === 'true'
        || container?.getAttribute('aria-required') === 'true'
        || /\*|Obligatorisk|Required/i.test(text(container));
      if (!required || controls.some((control) => control.getAttribute('aria-checked') === 'true')) continue;
      const label = text(container?.querySelector('.M7eMe, legend, [role="heading"], .question, .label') ?? null)
        || text(container).replace(text(group), '').replace(/Obligatorisk|Required/gi, '').trim()
        || 'Obligatoriskt val';
      missing.push({ label: label.slice(0, 180), reason: 'required_custom_choice_empty', required: true });
    }
    // React portals such as Qwio render required Ja/Nej questions as ordinary
    // buttons with aria-pressed, without radiogroup/required attributes.
    const customSeen = new Set();
    for (const button of Array.from(document.querySelectorAll('button[aria-pressed]'))) {
      if (!visible(button)) continue;
      const container = button.closest('fieldset, [role="group"], .field, .form-group, .form-field, .form-row, [class*="screening"], div');
      if (!container || customSeen.has(container)) continue;
      const choices = Array.from(container.querySelectorAll('button[aria-pressed]')).filter(visible);
      const choiceText = choices.map((choice) => text(choice).toLowerCase());
      if (choices.length < 2 || !choiceText.some((value) => /^(ja|yes)$/.test(value)) || !choiceText.some((value) => /^(nej|no)$/.test(value))) continue;
      customSeen.add(container);
      if (choices.some((choice) => choice.getAttribute('aria-pressed') === 'true')) continue;
      const ownText = text(container);
      const optionText = choices.map((choice) => text(choice)).join(' ');
      const label = ownText.replace(optionText, '').trim() || 'Obligatorisk Ja/Nej-fråga';
      missing.push({ label: label.slice(0, 180), reason: 'required_custom_choice_empty', required: true });
    }
    const pageText = text(document.body);
    if (/videofråga|video question|ladda upp video|record (a )?video/i.test(pageText) && /måste anges|required|obligatorisk/i.test(pageText)) {
      missing.push({ label: 'Obligatoriskt videosvar', reason: 'required_video_answer_missing', required: true });
    }
    return missing;
  })()`).catch((error) => {
    log.error({
      message: '[requiredStillMissing] evaluator failed',
      error: error instanceof Error ? error.message : String(error),
    });
    return [] as MissingField[];
  })));
  return all.flat() as MissingField[];
}

// ── Required account checkboxes ────────────────────────────────────────────

export async function checkRequiredAccountBoxes(root: Page | Frame): Promise<number> {
  const boxes = await root.$$('input[type=checkbox]');
  for (const box of boxes) {
    const meta = await box.evaluate((el) => {
      const e = el as HTMLInputElement;
      const text = (node: Element | null) => node?.textContent?.replace(/\s+/g, ' ').trim() || '';
      const idLabel = e.id ? text(document.querySelector(`label[for="${CSS.escape(e.id)}"]`)) : '';
      const label = [
        idLabel,
        text(e.closest('label')),
        text(e.closest('.field, .form-group, .form-field, div')),
        e.getAttribute('aria-label'),
      ].filter(Boolean).join(' ');
      return { checked: e.checked, disabled: e.disabled, required: e.required || e.getAttribute('aria-required') === 'true', label };
    }).catch(() => null);
    if (!meta || meta.disabled) continue;
    const label = meta.label.toLowerCase();
    const marketing = /newsletter|nyhetsbrev|marketing|erbjudanden|kampanj/.test(label);
    // Marketing is always declined. Required portal terms are intentionally
    // left untouched here; terms-handler owns their one-use TERMS_ACCEPT grant.
    if (marketing && meta.checked) await box.uncheck({ timeout: 3000 }).catch(() => {});
  }
  return 0;
}

// ── Name splitting ─────────────────────────────────────────────────────────

export function splitName(name?: string | null, email?: string | null): { fullName: string; firstName: string; lastName: string } {
  // An email local-part only resembles a name; it is not a verified candidate
  // fact and must never be promoted into application data.
  void email;
  const supplied = (name || '').trim();
  let parts = supplied.split(/\s+/).filter(Boolean);
  const title = (value: string) => value ? value[0].toUpperCase() + value.slice(1) : value;
  parts = parts.map((part) => /^[a-zåäö]+$/i.test(part) ? title(part.toLowerCase()) : part);
  const fullName = parts.join(' ');
  return { fullName, firstName: parts[0] ?? '', lastName: parts.slice(1).join(' ') };
}
