import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { chromium, type Browser, type ElementHandle, type Page } from 'playwright';
import { selectAriaComboboxOption } from './form-filler.js';

let browser: Browser;
let page: Page;

before(async () => {
  browser = await chromium.launch({ headless: true });
  page = await browser.newPage();
});

after(async () => {
  await browser.close();
});

async function setup(labels: string[]): Promise<ElementHandle> {
  await page.setContent(`
    <label for="react-select-school-input">School</label>
    <div class="react-select__control"><input id="react-select-school-input" role="combobox" aria-autocomplete="list" aria-controls="school-list" /></div>
    <div id="school-list" role="listbox" hidden></div>
    <script>
      const input = document.querySelector('input');
      const list = document.querySelector('#school-list');
      const labels = ${JSON.stringify(labels)};
      const render = () => {
        list.hidden = false;
        list.innerHTML = labels.map((label) => '<div role="option">' + label + '</div>').join('');
        for (const option of list.querySelectorAll('[role="option"]')) option.onclick = () => {
          input.value = option.textContent;
          list.hidden = true;
        };
      };
      input.addEventListener('focus', render);
      input.addEventListener('input', render);
    </script>
  `);
  return (await page.$('#react-select-school-input'))!;
}

describe('ARIA combobox selection', () => {
  it('selects and verifies one exact normalized school option', async () => {
    const input = await setup(['Göteborgs universitet', 'Stockholms universitet']);
    assert.equal(await selectAriaComboboxOption(page, input, 'Göteborgs universitet'), true);
    assert.equal(await input.inputValue(), 'Göteborgs universitet');
  });

  it('does not choose when a fuzzy answer is ambiguous', async () => {
    const input = await setup(['Stockholms universitet', 'Stockholms konstnärliga högskola']);
    assert.equal(await selectAriaComboboxOption(page, input, 'Stockholm'), false);
    assert.equal(await input.inputValue(), 'Stockholm');
  });
});
