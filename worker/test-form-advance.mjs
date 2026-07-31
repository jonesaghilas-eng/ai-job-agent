import { chromium } from 'playwright-core';

const browser = await chromium.launch({ headless: false });
const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await context.newPage();
await page.goto('http://localhost:3999/apply?guest=true');
console.log('URL', page.url());

const inputs = await page.$$('input, textarea, select');
const values = ['Test','Candidate','test@example.com','555-1234','123 Test St','Testville'];
for (let i=0;i<Math.min(inputs.length, values.length);i++) {
  const type = await inputs[i].evaluate(el => el.type).catch(() => 'text');
  if (type === 'file' || type === 'submit' || type === 'hidden') continue;
  await inputs[i].fill(values[i]);
  console.log('filled', i, values[i]);
}
const buttons = await page.$$('button, input[type=submit]');
for (const b of buttons) {
  const text = await b.evaluate(el => el.innerText || el.value || '');
  console.log('button', text);
  if (/continue/i.test(text)) {
    await b.evaluate(el => el.click());
    console.log('clicked');
    break;
  }
}
await page.waitForTimeout(3000);
console.log('after URL', page.url());
console.log('title', await page.title());
await browser.close();
