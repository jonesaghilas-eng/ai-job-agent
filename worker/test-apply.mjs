// Live read-and-fill test against a REAL application form. Does NOT submit.
// Usage: node test-apply.mjs   (reads WORKER_SECRET + APP_URL from .env; JOB_KEY + APPLY_URL from env)
import { chromium } from 'playwright';
import fs from 'node:fs';

// minimal .env loader
for (const line of fs.readFileSync(new URL('./.env', import.meta.url), 'utf8').split('\n')) {
  const m = line.match(/^([A-Z_]+)=(.*)$/);
  if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
}
const APP_URL = (process.env.APP_URL || '').replace(/\/$/, '');
const SECRET = process.env.WORKER_SECRET || '';
const JOB = process.env.JOB_KEY || '';
const APPLY = process.env.APPLY_URL || "";

const browser = await chromium.launch({ headless: true });
const page = await browser.newPage();
try {
  await page.goto(APPLY, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(3500); // let SPA render

  // best-effort cookie dismissal
  for (const t of ['Godkänn alla', 'Acceptera alla', 'Godkänn', 'Acceptera', 'Accept all', 'Tillåt alla']) {
    const b = page.locator(`button:has-text("${t}")`).first();
    if (await b.count().catch(() => 0)) { await b.click().catch(() => {}); break; }
  }
  await page.waitForTimeout(1000);

  const handles = await page.$$('input, textarea, select');
  const fields = [];
  const fileHandles = [];
  for (const h of handles) {
    const meta = await h.evaluate((el) => {
      const e = el;
      const type = e.tagName.toLowerCase() === 'select' ? 'select' : (e.type || 'text');
      const label =
        e.getAttribute('aria-label') || e.getAttribute('placeholder') ||
        (e.labels && e.labels[0]?.textContent?.trim()) || e.getAttribute('name') || e.id || '';
      return { type, label };
    });
    if (meta.type === 'file') { fileHandles.push(h); continue; }
    if (['hidden', 'submit', 'button', 'image', 'reset'].includes(meta.type)) continue;
    fields.push({ name: `field_${fields.length}`, label: meta.label, type: meta.type });
  }
  const fileInputs = fileHandles.length;

  let answers = [];
  let mapErr = null;
  try {
    const res = await fetch(`${APP_URL}/api/worker/map-fields`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${SECRET}` },
      body: JSON.stringify({ jobKey: JOB, fields }),
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) mapErr = `HTTP ${res.status}: ${JSON.stringify(j)}`;
    answers = j.answers || [];
  } catch (e) { mapErr = e.message; }

  // Test CV upload against the real file inputs (download from app → setInputFiles).
  let cvUploaded = 0;
  let cvErr = null;
  if (fileHandles.length) {
    try {
      const cvRes = await fetch(`${APP_URL}/api/worker/cv?jobKey=${encodeURIComponent(JOB)}`, {
        headers: { Authorization: `Bearer ${SECRET}` },
      });
      if (!cvRes.ok) {
        cvErr = `cv endpoint HTTP ${cvRes.status}`;
      } else {
        const fname = cvRes.headers.get('x-filename') || 'CV.pdf';
        const buf = Buffer.from(await cvRes.arrayBuffer());
        const tmp = `/tmp/nexus-cv-${Date.now()}-${fname}`;
        fs.writeFileSync(tmp, buf);
        for (const h of fileHandles) {
          try { await h.setInputFiles(tmp); cvUploaded++; } catch (e) { cvErr = e.message; }
        }
        fs.unlinkSync(tmp);
      }
    } catch (e) { cvErr = e.message; }
  }

  await page.screenshot({ path: new URL('./apply-test.png', import.meta.url).pathname, fullPage: true }).catch(() => {});

  console.log('===RESULT===');
  console.log(JSON.stringify({
    url: APPLY,
    fieldsFound: fields.length,
    cvUploadField: fileInputs > 0,
    fileInputs,
    cvUploaded,
    cvError: cvErr,
    mapError: mapErr,
    answersCount: answers.length,
    fields,
    answers,
  }, null, 2));
} catch (e) {
  console.log('===ERROR===', e instanceof Error ? e.message : e);
} finally {
  await browser.close();
}
