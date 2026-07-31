import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright';

const root = path.resolve(import.meta.dirname);
const temporary = mkdtempSync(path.join(tmpdir(), 'nexus-test-portal-'));
const uploadDir = path.join(temporary, 'uploads');
const cvPath = path.join(temporary, 'verified-cv.txt');
const server = http.createServer();
let port = 0;
let portal;
let browser;

async function json(url) {
  const response = await fetch(url);
  assert.equal(response.ok, true, `GET ${url} failed with ${response.status}`);
  return response.json();
}

async function inject(flag) {
  const response = await fetch(`http://127.0.0.1:${port}/admin/inject/${flag}`, { method: 'POST' });
  assert.equal(response.ok, true, `could not inject ${flag}`);
}

async function resetPortal() {
  const response = await fetch(`http://127.0.0.1:${port}/admin/inject/reset`, { method: 'POST' });
  assert.equal(response.ok, true, 'could not reset portal injections');
}

before(async () => {
  writeFileSync(cvPath, 'Verified test CV — no real candidate information.');
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  port = server.address().port;
  server.close();
  portal = spawn(process.execPath, ['server.js'], {
    cwd: root,
    env: { ...process.env, PORT: String(port), UPLOAD_DIR: uploadDir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const start = Date.now();
  while (Date.now() - start < 10_000) {
    try {
      await json(`http://127.0.0.1:${port}/admin/status`);
      break;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  assert.equal(portal.exitCode, null, 'test portal failed during startup');
  browser = await chromium.launch({ headless: true });
});

after(async () => {
  await browser?.close();
  if (portal && portal.exitCode === null) {
    portal.kill('SIGTERM');
    await once(portal, 'exit').catch(() => {});
  }
  server.close();
  rmSync(temporary, { recursive: true, force: true });
});

test('full browser application submits once and exposes strong host evidence', async () => {
  const origin = `http://127.0.0.1:${port}`;
  const page = await browser.newPage();
  await page.goto(`${origin}/login`);
  await page.getByLabel('Email').fill('test@example.com');
  await page.getByLabel('Password').fill('password');
  await page.getByRole('button', { name: 'Login' }).click();
  await page.waitForURL('**/profile');

  await page.getByLabel('Name').fill('Nexus Test Candidate');
  await page.getByLabel('Email').fill('candidate@example.test');
  await page.getByLabel('Phone').fill('+46700000000');
  await page.getByLabel('Address').fill('Testgatan 1');
  await page.getByRole('button', { name: 'Save' }).click();
  await page.getByRole('link', { name: 'Continue to application' }).click();

  await page.getByLabel('First name *').fill('Nexus');
  await page.getByLabel('Last name *').fill('Candidate');
  await page.getByLabel('Email *').fill('candidate@example.test');
  await page.getByLabel('Phone *').fill('+46700000000');
  await page.getByLabel('Address *').fill('Testgatan 1');
  await page.getByLabel('City *').fill('Stockholm');
  await page.getByRole('button', { name: 'Continue' }).click();

  await page.locator('input[name="employer_1"]').fill('Nexus Labs');
  await page.locator('input[name="role_1"]').fill('Engineer');
  await page.locator('input[name="years_1"]').fill('4');
  await page.getByRole('button', { name: 'Continue' }).click();

  await page.getByLabel('Degree *').fill('BSc Computer Science');
  await page.getByLabel('School *').fill('Nexus University');
  await page.getByLabel('Graduation year *').fill('2020');
  await page.getByLabel('TypeScript').check();
  await page.getByRole('button', { name: 'Continue' }).click();

  await page.locator('input[name="cv"]').setInputFiles(cvPath);
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByRole('button', { name: 'Submit application' }).click();
  await page.waitForURL('**/confirmation?applicationId=*');
  await assert.doesNotReject(page.getByText('Thank you, your application has been received.').waitFor());

  const applicationId = new URL(page.url()).searchParams.get('applicationId');
  assert.ok(applicationId, 'confirmation must include a provider application id');
  const status = await json(`${origin}/admin/status`);
  assert.equal(status.applications.length, 1);
  assert.equal(status.applications[0].applicationId, applicationId);
  assert.equal(status.applications[0].personal.email, 'candidate@example.test');
  assert.equal(status.uploads.length, 1);
  assert.equal(status.uploads[0].originalName, 'verified-cv.txt');
  await page.close();
});

test('CAPTCHA is visible as a human blocker and cannot create an application', async () => {
  await resetPortal();
  await inject('captcha');
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${port}/login`);

  await assert.doesNotReject(page.locator('#captcha').waitFor());
  await assert.doesNotReject(page.getByText('Security check required').waitFor());
  const status = await json(`http://127.0.0.1:${port}/admin/status`);
  assert.equal(status.applications.length, 1, 'a CAPTCHA view must not submit anything');
  await page.close();
});

test('MFA stays an explicit human gate and a transient network error does not submit', async () => {
  await resetPortal();
  await inject('mfa');
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${port}/login`);
  await assert.doesNotReject(page.getByLabel('MFA code').waitFor());
  await page.getByLabel('Email').fill('test@example.com');
  await page.getByLabel('Password').fill('password');
  await page.getByRole('button', { name: 'Login' }).click();
  assert.match(page.url(), /\/login/, 'login must not silently bypass MFA');

  await resetPortal();
  await inject('network');
  const unavailable = await page.goto(`http://127.0.0.1:${port}/login`);
  assert.equal(unavailable?.status(), 503);
  const recovered = await page.goto(`http://127.0.0.1:${port}/login`);
  assert.equal(recovered?.status(), 200, 'one-shot network fault must be recoverable');
  const status = await json(`http://127.0.0.1:${port}/admin/status`);
  assert.equal(status.applications.length, 1, 'network handling must not create a submission');
  await page.close();
});
