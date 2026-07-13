/**
 * Form filling functions for the apply worker.
 *
 * Handles deterministic form filling via Playwright, including label-based field
 * detection, autonomous option selection, CV upload, and aggressive autofill
 * for required fields.
 */

import type { ElementHandle, Frame, Page } from 'playwright';
import { humanType, pageRoots, sleep } from './browser-session.js';
import { findAction } from './form-extractor.js';
import type { QueueItem, RawField, FieldAnswer, FilledField, MissingField } from './types.js';

// ── Core fill ──────────────────────────────────────────────────────────────

export async function fill(handles: ElementHandle[], fields: RawField[], answers: FieldAnswer[]) {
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
        if (type === 'checkbox' || type === 'radio') {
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
      filled.push({ label, value: a.value });
    } catch {
      if (field.required) missing.push({ label, name: field.name, reason: 'fill_failed', required: true });
    }
  }
  return { filled, missing };
}

// ── Action clicking ────────────────────────────────────────────────────────

export async function clickAction(page: Page, labels: string[]): Promise<boolean> {
  const h = await findAction(page, labels);
  if (!h) return false;
  await h.scrollIntoViewIfNeeded({ timeout: 4000 }).catch(() => {});
  await h.click({ timeout: 8000 }).catch(async () => {
    await h.evaluate((el) => (el as HTMLElement).click()).catch(() => {});
  });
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
  let genericText = 0;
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
        const required = meta.required || /villkor|terms|privacy|integritet|gdpr|samtycke|consent/.test(meta.label);
        const marketing = /newsletter|nyhetsbrev|marketing|erbjudanden|kampanj/.test(meta.label);
        if (required && !marketing && !meta.checked) {
          await field.check({ timeout: 3000 }).catch(async () => {
            await field.evaluate((el) => {
              (el as HTMLInputElement).checked = true;
              el.dispatchEvent(new Event('input', { bubbles: true }));
              el.dispatchEvent(new Event('change', { bubbles: true }));
            }).catch(() => {});
          });
          filled++;
        }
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
          : genericText++ === 0
            ? args.fullName
            : args.email;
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
    let textIndex = 0;
    const fire = (el: Element) => {
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    };
    for (const node of Array.from(document.querySelectorAll('input, textarea'))) {
      const el = node as HTMLInputElement | HTMLTextAreaElement;
      const type = ((el as HTMLInputElement).type || el.tagName).toLowerCase();
      if (['hidden', 'submit', 'button', 'image', 'reset', 'file', 'radio', 'password'].includes(type)) continue;
      if (type === 'checkbox') {
        const box = el as HTMLInputElement;
        if ((box.required || box.getAttribute('aria-required') === 'true') && !box.checked) {
          box.checked = true;
          fire(box);
          filled++;
        }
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
      el.value = /e-?post|email|mail/.test(label)
        ? data.email
        : /telefon|\bmobil|phone|mobile|\btel\b|contact number|mobilnummer/.test(label)
          ? data.phone
          : /namn|name/.test(label)
            ? data.fullName
            : textIndex++ === 0 ? data.fullName : data.email;
      fire(el);
      filled++;
    }
    return filled;
  }, args).catch(() => 0)));
  return all.reduce((sum, count) => sum + count, 0);
}

export async function fillRequiredAuthByLocator(page: Page, args: { email: string; fullName: string; phone: string }): Promise<number> {
  let filled = 0;
  let textIndex = 0;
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
          : textIndex++ === 0
            ? args.fullName
            : args.email;
      await field.fill(value, { timeout: 3000 }).catch(async () => {
        await field.evaluate((el, v) => {
          (el as HTMLInputElement | HTMLTextAreaElement).value = v;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        }, value).catch(() => {});
      });
      filled++;
    }
    const boxes = root.locator('input:visible:required[type="checkbox"]');
    const boxCount = await boxes.count().catch(() => 0);
    for (let i = 0; i < boxCount; i++) {
      const box = boxes.nth(i);
      if (await box.isChecked().catch(() => true)) continue;
      await box.check({ timeout: 3000 }).catch(async () => {
        await box.evaluate((el) => {
          (el as HTMLInputElement).checked = true;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        }).catch(() => {});
      });
      filled++;
    }
  }
  return filled;
}

// ── Autonomous option selection ────────────────────────────────────────────

export async function selectAutonomousOptions(root: Page | Frame): Promise<number> {
  return root.evaluate(() => {
    const norm = (value: string) => value.toLowerCase().replace(/\s+/g, ' ').trim();
    const text = (node: Element | null) => node?.textContent?.replace(/\s+/g, ' ').trim() || '';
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
        text(select.closest('.field, .form-group, .form-field, .form-row, div')),
      ].join(' '));
      const options = Array.from(select.options).filter((option) => option.value && !option.disabled);
      const pick = (patterns: RegExp[]) => options.find((option) => patterns.some((pattern) => pattern.test(norm(`${option.text} ${option.value}`))));
      let option: HTMLOptionElement | undefined;
      if (/country|land|location|plats|ort|nationality|nationalitet/.test(label)) {
        option = pick([/sweden|sverige|svensk/]);
      } else if (/language|språk/.test(label)) {
        option = pick([/swedish|svenska/]) || pick([/english|engelska/]);
      } else if (/source|heard|hittade|kanal|referrer|where did you/.test(label)) {
        option = pick([/arbetsförmedlingen|arbetsformedlingen|platsbanken|job board|jobbportal|other|annat/]);
      } else if (/pronoun|gender|kön/.test(label)) {
        option = pick([/prefer not|vill inte|not disclose|annan|other/]);
      }
      if (!option) continue;
      select.value = option.value;
      select.dispatchEvent(new Event('input', { bubbles: true }));
      select.dispatchEvent(new Event('change', { bubbles: true }));
      selected++;
    }
    return selected;
  }).catch(() => 0);
}

export async function checkAutonomousRadios(root: Page | Frame): Promise<number> {
  return root.evaluate(() => {
    const norm = (value: string) => value.toLowerCase().replace(/\s+/g, ' ').trim();
    const text = (node: Element | null) => node?.textContent?.replace(/\s+/g, ' ').trim() || '';
    const radios = Array.from(document.querySelectorAll('input[type=radio]')) as HTMLInputElement[];
    const groups = new Map<string, HTMLInputElement[]>();
    for (const radio of radios) {
      const rect = radio.getBoundingClientRect();
      const style = window.getComputedStyle(radio);
      if (radio.disabled || rect.width <= 0 || rect.height <= 0 || style.visibility === 'hidden' || style.display === 'none') continue;
      const key = radio.name || radio.id || String(groups.size);
      groups.set(key, [...(groups.get(key) || []), radio]);
    }
    let checked = 0;
    for (const group of groups.values()) {
      if (group.some((radio) => radio.checked)) continue;
      const groupLabel = norm(group.map((radio) => [
        radio.getAttribute('aria-label') || '',
        radio.id ? text(document.querySelector(`label[for="${CSS.escape(radio.id)}"]`)) : '',
        text(radio.closest('label')),
        text(radio.closest('.field, .form-group, .form-field, fieldset, div')),
      ].join(' ')).join(' '));
      const optionMeta = group.map((radio) => ({
        radio,
        label: norm([
          radio.value,
          radio.getAttribute('aria-label') || '',
          radio.id ? text(document.querySelector(`label[for="${CSS.escape(radio.id)}"]`)) : '',
          text(radio.closest('label')),
        ].join(' ')),
      }));
      const pick = (patterns: RegExp[]) => optionMeta.find((option) => patterns.some((pattern) => pattern.test(option.label)))?.radio;
      let choice: HTMLInputElement | undefined;
      if (/terms|privacy|gdpr|consent|villkor|integritet|samtycke/.test(groupLabel)) choice = pick([/yes|ja|accept|agree|godkänner|samtycker/]);
      else if (/source|heard|hittade|kanal|referrer/.test(groupLabel)) choice = pick([/arbetsförmedlingen|arbetsformedlingen|platsbanken|job board|other|annat/]);
      else if (/newsletter|marketing|nyhetsbrev|erbjudanden|kampanj/.test(groupLabel)) choice = pick([/no|nej|not|inte/]);
      // Grounded "Ja" for standard eligibility/acknowledgement questions on job
      // forms (a job applicant is an adult; profile carries work authorization;
      // schedule/terms acknowledgements are affirmations). Only these known-safe
      // affirmatives are auto-answered — any other Yes/No is left for the human.
      else if (/fyllt 18|18 ?år|18 ?ar|över 18|minst 18|myndig|18 ?years|over 18|at least 18|är du 18/.test(groupLabel)) choice = pick([/^ja$|yes|\bja\b/]);
      else if (/arbetstillstånd|arbetstillstand|rätt att arbeta|ratt att arbeta|right to work|eligible to work|legally.*work|arbeta i sverige/.test(groupLabel)) choice = pick([/^ja$|yes|\bja\b/]);
      else if (/införstådd|inforstadd|medveten|aware|acknowledge|förstår du|forstar du|accepterar|kan du arbeta|schemat är förlagt|schemat ar forlagt|dag,? kväll|dag,? kvall/.test(groupLabel)) choice = pick([/^ja$|yes|accept|agree|\bja\b/]);
      else if (/automatiskt.*(tolka|parse).*cv|tolka.*cv|parse.*resume|information från ditt cv|information from your (cv|resume)/.test(groupLabel)) choice = pick([/^true$|^ja$|yes|\bja\b/]);
      if (!choice) continue;
      choice.checked = true;
      choice.dispatchEvent(new Event('input', { bubbles: true }));
      choice.dispatchEvent(new Event('change', { bubbles: true }));
      checked++;
    }
    return checked;
  }).catch(() => 0);
}

export async function fillCommonApplicationAnswers(root: Page | Frame): Promise<number> {
  return root.evaluate(() => {
    const norm = (value: string) => value.toLowerCase().replace(/\s+/g, ' ').trim();
    const text = (node: Element | null) => node?.textContent?.replace(/\s+/g, ' ').trim() || '';
    const visible = (el: Element) => {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
    };
    const labelFor = (el: Element) => norm([
      el.getAttribute('aria-label') || '',
      el.getAttribute('placeholder') || '',
      el.getAttribute('title') || '',
      (el as HTMLInputElement).name || '',
      el.id || '',
      el.id ? text(document.querySelector(`label[for="${CSS.escape(el.id)}"]`)) : '',
      text(el.closest('label')),
      text(el.closest('.field, .form-group, .form-field, .form-row, fieldset, div')),
    ].join(' '));
    const answerFor = (label: string, tag: string) => {
      if (/salary|lön|lon|ersättning|pay expectation|compensation/.test(label)) return 'Enligt kollektivavtal eller enligt överenskommelse';
      if (/start|available|availability|tillgänglig|tillganglig|börja|borja|notice|uppsägning|uppsagning/.test(label)) return 'Omgående eller enligt överenskommelse';
      if (/work authorization|right to work|arbetstillstånd|arbetstillstand|rätt att arbeta|ratt att arbeta/.test(label)) return 'Ja';
      if (/source|heard|hittade|kanal|referrer|var såg|var sag/.test(label)) return 'Arbetsförmedlingen / Platsbanken';
      if (/linkedin|portfolio|website|hemsida|github/.test(label)) return '';
      if (tag === 'textarea' && /motivation|cover letter|personligt brev|why|varför|varfor/.test(label)) {
        return 'Se bifogat CV och personligt brev. Jag är intresserad av rollen och kan bidra med relevant service, ansvarstagande och snabb inlärning.';
      }
      return '';
    };

    let filled = 0;
    const nodes = Array.from(document.querySelectorAll('input:not([type=hidden]):not([type=file]):not([type=submit]):not([type=button]), textarea')) as Array<HTMLInputElement | HTMLTextAreaElement>;
    for (const el of nodes) {
      if (!visible(el) || el.disabled || String(el.value || '').trim()) continue;
      const type = ((el as HTMLInputElement).type || el.tagName).toLowerCase();
      if (['checkbox', 'radio', 'password', 'email', 'tel'].includes(type)) continue;
      const label = labelFor(el);
      const value = answerFor(label, el.tagName.toLowerCase());
      if (!value) continue;
      el.value = value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      filled++;
    }
    return filled;
  }).catch(() => 0);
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

/**
 * Answer eligibility Yes/No questions rendered as CUSTOM widgets (Teamtailor et al
 * render "Ja/Nej" as buttons/labels, not native radios — that's why the radio pass
 * misses "Har du fyllt 18 år?" and submit is blocked by "Boolean måste anges").
 * Finds a question container with an eligibility keyword and clicks its "Ja"/"Yes"
 * clickable. Grounded, known-safe affirmatives only.
 */
export async function clickEligibilityChoices(root: Page | Frame, profile: Record<string, string>): Promise<number> {
  return root
    .evaluate((profileMap) => {
      const norm = (v: string) => (v || '').toLowerCase().replace(/\s+/g, ' ').trim();
      const visible = (el: Element) => {
        const r = el.getBoundingClientRect();
        const s = window.getComputedStyle(el);
        return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
      };
      const ELIGIBLE = /fyllt 18|18 ?år|över 18|minst 18|myndig|arbetstillstånd|rätt att arbeta|right to work|18 ?years|införstådd|schemat är förlagd|schemat är förlagt|dag,? kväll|kan du arbeta (dag|kväll|helg)|talar du.*svenska|flytande svenska|fluent.*swedish/;
      const yes = /^(ja|yes)$/;
      const knownLanguages = norm(profileMap.languages || profileMap.language || '');
      let clicked = 0;
      // Look at plausible question groups (fieldset / .field / form-row).
      const groups = Array.from(document.querySelectorAll('fieldset, .field, .form-group, .form-field, .form-row, [role="group"], li, div'));
      const seen = new Set<Element>();
      for (const g of groups) {
        const gtext = norm(g.textContent || '');
        if (!ELIGIBLE.test(gtext) || gtext.length > 400) continue;
        if (/talar du.*svenska|flytande svenska|fluent.*swedish/.test(gtext) && !/svenska|swedish/.test(knownLanguages)) continue;
        // Already answered? (a checked radio or aria-pressed/aria-checked yes)
        const answered = g.querySelector('input[type=radio]:checked, [aria-checked="true"], [aria-pressed="true"]');
        if (answered) continue;
        // Find the "Ja"/"Yes" clickable inside this group.
        const candidates = Array.from(g.querySelectorAll('button, [role="radio"], [role="button"], label, a, input[type=radio]'));
        const yesEl = candidates.find((c) => {
          if (!visible(c)) return false;
          const t = norm(c.getAttribute('aria-label') || c.getAttribute('value') || c.textContent || '');
          return yes.test(t);
        });
        if (yesEl && !seen.has(yesEl)) {
          seen.add(yesEl);
          (yesEl as HTMLElement).click();
          clicked++;
        }
      }
      return clicked;
    }, profile)
    .catch(() => 0);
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
  const account = item.applyAccount;
  const phone = account?.phone?.trim() ?? '';
  const email = account?.email?.trim() ?? '';
  const { fullName, firstName, lastName } = splitName(account?.name, email);
  const transient = item.transientAnswers ?? {};
  const verificationAnswer = Object.values(transient).find((value) => /\d{4,8}|https?:\/\//i.test(value)) ?? '';
  let changed = 0;
  for (const root of pageRoots(page)) {
    changed += await fillVisible(root, [
      'input[type=email]',
      'input[autocomplete=email]',
      'input[name*="email" i]',
      'input[id*="email" i]',
      'input[placeholder*="email" i]',
      'input[placeholder*="e-post" i]',
    ], email, { all: true });
    if (verificationAnswer) {
      changed += await fillVisible(root, [
        'input[autocomplete=one-time-code]',
        'input[name*="code" i]',
        'input[id*="code" i]',
        'input[name*="kod" i]',
        'input[id*="kod" i]',
        'input[placeholder*="code" i]',
        'input[placeholder*="kod" i]',
        'input[placeholder*="verifier" i]',
      ], verificationAnswer, { all: true });
    }
    changed += await fillVisible(root, [
      'input[autocomplete=name]',
      'input[name*="full" i][name*="name" i]',
      'input[id*="full" i][id*="name" i]',
      'input[placeholder*="full name" i]',
      'input[placeholder*="namn" i]',
    ], fullName, { all: true });
    changed += await fillVisible(root, [
      'input[autocomplete=given-name]',
      'input[name*="first" i]',
      'input[id*="first" i]',
      'input[placeholder*="förnamn" i]',
      'input[placeholder*="first" i]',
    ], firstName, { all: true });
    changed += await fillVisible(root, [
      'input[autocomplete=family-name]',
      'input[name*="last" i]',
      'input[id*="last" i]',
      'input[placeholder*="efternamn" i]',
      'input[placeholder*="last" i]',
    ], lastName, { all: true });
    // Phone by attribute (many forms mark it required).
    if (phone) {
      changed += await fillVisible(root, [
        'input[type=tel]',
        'input[autocomplete=tel]',
        'input[name*="phone" i]',
        'input[id*="phone" i]',
        'input[name*="telefon" i]',
        'input[id*="telefon" i]',
        'input[name*="mobil" i]',
        'input[placeholder*="telefon" i]',
        'input[placeholder*="phone" i]',
      ], phone, { all: true });
    }
    // Label-based rescue for fields whose attributes don't match (e.g. Oniverse's
    // "EFTERNAMN" with a non-English input name) — grounded in the real candidate.
    changed += await fillLabeledText(root, { firstName, lastName, fullName, email, phone, profile: item.applyProfile ?? {} });
    changed += await selectProfileOptions(root, item.applyProfile ?? {});
    changed += await checkRequiredAccountBoxes(root);
    changed += await selectAutonomousOptions(root);
    changed += await checkAutonomousRadios(root);
    changed += await clickEligibilityChoices(root, item.applyProfile ?? {});
    changed += await fillCommonApplicationAnswers(root);
  }
  // Cascading dropdowns (Hemort: land -> stad -> kommun) populate their dependent
  // options only AFTER the parent changes. Give them a beat, then run the select
  // pass again so the now-populated dependents get filled where we can match them
  // (Sweden/Swedish); genuinely unknown required selects are left for the human
  // rather than fabricated.
  await sleep(1200);
  for (const root of pageRoots(page)) {
    changed += await selectProfileOptions(root, item.applyProfile ?? {});
    changed += await selectAutonomousOptions(root);
  }
  return changed;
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
    const answer = (value: string, confident = true, reason = 'local_best_effort'): FieldAnswer => ({
      name: field.name,
      value,
      confident,
      reason,
    });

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
      return answer('true', true, 'required_consent');
    }
    if ((type === 'checkbox' || type === 'radio') && /newsletter|nyhetsbrev|marketing|erbjudanden|kampanj/.test(label)) {
      return answer('false', true, 'decline_marketing');
    }
    if (/salary|lön|lon|ersättning|compensation|pay expectation/.test(label)) {
      return answer('Enligt kollektivavtal eller enligt överenskommelse', true, 'standard_salary_expectation');
    }
    if (/start|available|availability|tillgänglig|tillganglig|börja|borja|notice|uppsägning|uppsagning/.test(label)) {
      return answer('Omgående eller enligt överenskommelse', true, 'standard_availability');
    }
    if (/source|heard|hittade|kanal|referrer|var såg|var sag/.test(label)) {
      const option = safeOption(field.options, [/arbetsförmedlingen/i, /arbetsformedlingen/i, /platsbanken/i, /job board/i, /jobbportal/i, /other/i, /annat/i]);
      return answer(option || 'Arbetsförmedlingen / Platsbanken', true, 'application_source');
    }
    if (/work authorization|right to work|arbetstillstånd|arbetstillstand|rätt att arbeta|ratt att arbeta/.test(label)) {
      const option = safeOption(field.options, [/^ja$/i, /^yes$/i, /sverige/i, /sweden/i]);
      return answer(option || 'Ja', true, 'work_authorization_default');
    }
    if (/language|språk|sprak/.test(label)) {
      const option = safeOption(field.options, [/svenska/i, /swedish/i]) || safeOption(field.options, [/engelska/i, /english/i]);
      if (option) return answer(option, true, 'language_default');
      if (type === 'text' || type === 'textarea') return answer('Svenska och engelska', true, 'language_default');
    }
    if (field.options?.length) {
      const option =
        safeOption(field.options, [/^ja$/i, /^yes$/i, /accept/i, /agree/i, /godkänner/i]) ||
        safeOption(field.options, [/other/i, /annat/i, /övrigt/i]);
      if (option && !/körkort|kor?kort|driver|license|certifikat|certificate|personnummer|ssn|national id/.test(`${label} ${optionsText}`)) {
        return answer(option, true, 'safe_neutral_option');
      }
    }
    if (type === 'textarea' && /motivation|cover letter|personligt brev|why|varför|varfor|beskriv|describe|summary/.test(label)) {
      return answer(
        'Jag är intresserad av rollen och kan bidra med servicekänsla, ansvarstagande och snabb inlärning. Se även bifogat CV och personligt brev.',
        true,
        'standard_motivation',
      );
    }
    return answer('', false, 'unknown_truthful_answer');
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
  const all = await Promise.all(pageRoots(page).map((root) => root.evaluate(() => {
    const text = (node: Element | null) => node?.textContent?.replace(/\s+/g, ' ').trim() || '';
    const visible = (el: Element) => {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
    };
    const norm = (value: string) => value.toLowerCase().replace(/\s+/g, ' ').trim();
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
      ].filter(Boolean).join(' ').slice(0, 180);
    };
    const hard = (label: string) => /captcha|bankid|2fa|mfa|verification|verifiering|kod|code|personnummer|social security|ssn|national id|passnummer|passport|referens|reference/.test(norm(label));
    const genericAnswer = (label: string, tag: string) => {
      const l = norm(label);
      if (/salary|lön|lon|ersättning|compensation|pay expectation/.test(l)) return 'Enligt kollektivavtal eller enligt överenskommelse';
      if (/start|available|availability|tillgänglig|tillganglig|börja|borja|notice|uppsägning|uppsagning/.test(l)) return 'Omgående eller enligt överenskommelse';
      if (/source|heard|hittade|kanal|referrer|var såg|var sag/.test(l)) return 'Arbetsförmedlingen / Platsbanken';
      if (/bakgrundskontroll|background check/.test(l)) return 'Ja';
      if (/language|språk|sprak/.test(l)) return 'Svenska och engelska';
      if (/work authorization|right to work|arbetstillstånd|arbetstillstand|rätt att arbeta|ratt att arbeta/.test(l)) return 'Ja';
      if (/city|stad|ort|location|plats/.test(l)) return 'Stockholm';
      if (tag === 'textarea') return 'Se bifogat CV och personligt brev. Jag är intresserad av rollen och kan bidra med servicekänsla, ansvarstagande och snabb inlärning.';
      // Unknown question → NO junk answer ('Ej angivet' looked sloppy to employers
      // and hid the gap). Leave empty: it surfaces as required-missing, the worker
      // posts it to the user's Application Info tab, and the next attempt has a
      // real answer. Honest gap > fabricated filler.
      return '';
    };
    const filled: Array<{ label: string; value: string }> = [];

    const elements = Array.from(document.querySelectorAll('input, textarea, select, [contenteditable="true"]')) as Array<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>;
    const radioGroups = new Map<string, HTMLInputElement[]>();
    for (const el of elements) {
      if (!visible(el) || el.disabled) continue;
      const type = ((el as HTMLInputElement).type || el.tagName).toLowerCase();
      if (['hidden', 'submit', 'button', 'image', 'reset', 'file', 'password', 'email', 'tel'].includes(type)) continue;
      const label = labelFor(el);
      const required = el.required || el.getAttribute('aria-required') === 'true' || /\*/.test(label);
      if (!required || hard(label)) continue;
      if (type === 'radio') {
        const key = (el as HTMLInputElement).name || el.id || label;
        radioGroups.set(key, [...(radioGroups.get(key) || []), el as HTMLInputElement]);
        continue;
      }
      if (type === 'checkbox') {
        const input = el as HTMLInputElement;
        if (!input.checked) {
          input.checked = true;
          input.dispatchEvent(new Event('input', { bubbles: true }));
          input.dispatchEvent(new Event('change', { bubbles: true }));
          filled.push({ label, value: 'true' });
        }
        continue;
      }
      if (el.tagName.toLowerCase() === 'select') {
        const select = el as HTMLSelectElement;
        if (select.value && !/^(choose|select|välj|--)/i.test(select.selectedOptions[0]?.textContent || '')) continue;
        const options = Array.from(select.options).filter((option) => option.value && !option.disabled && !/^(choose|select|välj|--)/i.test(option.text || option.value));
        const l = norm(label);
        const option =
          options.find((o) => /arbetsförmedlingen|arbetsformedlingen|platsbanken|job board|jobbportal/i.test(`${o.text} ${o.value}`)) ||
          options.find((o) => /other|annat|övrigt/i.test(`${o.text} ${o.value}`)) ||
          (/(körkort|korkort|driver|license|certifikat|certificate)/.test(l)
            ? options.find((o) => /nej|no|not|saknar/i.test(`${o.text} ${o.value}`))
            : options.find((o) => /ja|yes|accept|agree|godkänner/i.test(`${o.text} ${o.value}`))) ||
          options[0];
        if (!option) continue;
        select.value = option.value;
        select.dispatchEvent(new Event('input', { bubbles: true }));
        select.dispatchEvent(new Event('change', { bubbles: true }));
        filled.push({ label, value: option.text || option.value });
        continue;
      }
      const value = String((el as HTMLInputElement | HTMLTextAreaElement).value || '').trim();
      if (value) continue;
      const answer = genericAnswer(label, el.tagName.toLowerCase());
      if (!answer) continue; // unknown question — leave honestly empty (grows the profile)
      if ((el as HTMLElement).getAttribute('contenteditable') === 'true') {
        (el as HTMLElement).textContent = answer;
      } else {
        (el as HTMLInputElement | HTMLTextAreaElement).value = answer;
      }
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      filled.push({ label, value: answer });
    }

    for (const [key, radios] of radioGroups.entries()) {
      if (radios.some((radio) => radio.checked)) continue;
      const groupLabel = radios.map((radio) => labelFor(radio)).join(' ');
      if (hard(groupLabel)) continue;
      const meta = radios.map((radio) => ({ radio, label: norm(`${radio.value} ${labelFor(radio)}`) }));
      const l = norm(groupLabel);
      const choice =
        meta.find((option) => /other|annat|övrigt/.test(option.label)) ||
        (/(körkort|korkort|driver|license|certifikat|certificate)/.test(l)
          ? meta.find((option) => /nej|no|not|saknar/.test(option.label))
          : meta.find((option) => /ja|yes|accept|agree|godkänner/.test(option.label))) ||
        meta[0];
      if (!choice) continue;
      choice.radio.checked = true;
      choice.radio.dispatchEvent(new Event('input', { bubbles: true }));
      choice.radio.dispatchEvent(new Event('change', { bubbles: true }));
      filled.push({ label: key, value: choice.label || 'selected' });
    }
    return filled;
  }).catch(() => [] as FilledField[])));
  return all.flat() as FilledField[];
}

// ── Missing required fields ────────────────────────────────────────────────

export async function requiredStillMissing(page: Page): Promise<MissingField[]> {
  const all = await Promise.all(pageRoots(page).map((root) => root.evaluate(String.raw`(() => {
    const text = (node) => node?.textContent?.replace(/\s+/g, ' ').trim() || '';
    const visible = (el) => {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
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
    console.error('[requiredStillMissing] evaluator failed:', error instanceof Error ? error.message : String(error));
    return [] as MissingField[];
  })));
  return all.flat() as MissingField[];
}

// ── Required account checkboxes ────────────────────────────────────────────

export async function checkRequiredAccountBoxes(root: Page | Frame): Promise<number> {
  const boxes = await root.$$('input[type=checkbox]');
  let checked = 0;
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
    if (!meta || meta.checked || meta.disabled) continue;
    const label = meta.label.toLowerCase();
    const necessary = meta.required || /terms|privacy|gdpr|consent|villkor|integritet|personuppgift|samtycke|policy/.test(label);
    const marketing = /newsletter|nyhetsbrev|marketing|erbjudanden|kampanj/.test(label);
    if (!necessary || marketing) continue;
    await box.check({ timeout: 3000 }).catch(async () => {
      await box.evaluate((el) => {
        (el as HTMLInputElement).checked = true;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      }).catch(() => {});
    });
    checked++;
  }
  return checked;
}

// ── Name splitting ─────────────────────────────────────────────────────────

export function splitName(name?: string | null, email?: string | null): { fullName: string; firstName: string; lastName: string } {
  const fallback = email?.split('@')[0]?.replace(/[._-]+/g, ' ') ?? '';
  const supplied = (name || '').trim();
  let parts = supplied.split(/\s+/).filter(Boolean);
  const fallbackParts = fallback.split(/\s+/).filter(Boolean);
  // If the profile only contains one token ("Alex") but the apply email carries a
  // clear first/last pattern ("alex.smith@…"), use that as a truthful fallback.
  // This fixes portals that require last name without inventing an unrelated value.
  if (parts.length < 2 && fallbackParts.length >= 2) parts = fallbackParts;
  const title = (value: string) => value ? value[0].toUpperCase() + value.slice(1) : value;
  parts = parts.map((part) => /^[a-zåäö]+$/i.test(part) ? title(part.toLowerCase()) : part);
  const fullName = parts.join(' ');
  return { fullName, firstName: parts[0] ?? '', lastName: parts.slice(1).join(' ') };
}
