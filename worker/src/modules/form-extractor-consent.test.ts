import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { extractFields } from './form-extractor.js';

describe('extractFields hidden consent detection', () => {
  it('exposes a hidden consent input as a checkbox the mapper can answer', async () => {
    const browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
    await page.setContent(`
      <form id="main-form">
        <div class="field">
          <label for="firstName">Förnamn</label>
          <input type="text" id="firstName" name="firstName" required>
        </div>
        <input type="hidden" name="candidate[consent_given]" id="candidate_consent_given" value="0">
        <div class="text-center">
          När jag skickar in ansökan godkänner jag <a href="/privacy">Integritetspolicy</a>
          och att ni får lagra mina personuppgifter för att kunna hantera min ansökan.
        </div>
        <button type="submit">Skicka</button>
      </form>
    `);

    const { fields } = await extractFields(page);
    await browser.close();

    const consent = fields.find((f) => f.type === 'checkbox' && /consent|integritetspolicy|godkänner|personuppgift/i.test(f.label || ''));
    assert.ok(consent, 'hidden consent should be exposed as a checkbox field');
    assert.ok(/Integritetspolicy|godkänner|personuppgift/i.test(consent.label || ''), `label should contain terms: ${consent.label}`);
    assert.strictEqual(consent.required, true);
  });

  it('does not expose an ordinary hidden input as a checkbox', async () => {
    const browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
    await page.setContent(`
      <form>
        <input type="text" name="email" required>
        <input type="hidden" name="csrf_token" id="csrf_token" value="abc123">
        <button type="submit">Skicka</button>
      </form>
    `);

    const { fields } = await extractFields(page);
    await browser.close();

    const hidden = fields.find((f) => /csrf/.test(f.name || ''));
    assert.strictEqual(hidden, undefined);
  });
});
