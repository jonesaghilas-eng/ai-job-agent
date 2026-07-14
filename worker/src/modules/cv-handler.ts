/**
 * CV handling for the Nexus apply worker.
 *
 * Fetch, cache, and upload the applicant's CV/resume into the browser form.
 * Also provides a signed public URL so self-hosted Skyvern can download the
 * file without cloud storage.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Page, ElementHandle } from 'playwright';
import { pageRoots } from './browser-session.js';
import { findAction, acceptConsent, NEXT_ACTIONS } from './form-extractor.js';
import { checkAutonomousRadios } from './form-filler.js';
import { skyvernFetch } from './skyvern.js';

// ── Environment (same contract as index.ts) ────────────────────────────────

const APP_URL = (process.env.APP_URL ?? '').replace(/\/$/, '');
const WORKER_SECRET = process.env.WORKER_SECRET ?? '';
const SKYVERN_ENABLED = process.env.SKYVERN_ENABLED === 'true' && Boolean(process.env.SKYVERN_API_KEY ?? '');

// ── CV cache ───────────────────────────────────────────────────────────────

const CV_CACHE_TTL_MS = 60_000;
const cvCache = new Map<string, { cv: { filename: string; mime: string; buf: Buffer } | null; at: number }>();

// ── Fetch & prepare ────────────────────────────────────────────────────────

// In-memory registry of temporary CV files created by uploadCv(). The worker
// keeps these files alive until the whole application is submitted because
// some multi-step forms only read the file from disk at the moment of submit.
const cvTempFiles = new Set<string>();

export function cleanupCvTempFiles(): void {
  for (const tmp of cvTempFiles) {
    try { fs.unlinkSync(tmp); } catch { /* already gone */ }
  }
  cvTempFiles.clear();
}

/**
 * Fetch the applicant's CV file from the app backend. Results are cached for
 * 60 s so repeated calls during a single apply flow don't re-download.
 */
export async function fetchCvFile(
  jobKey: string,
  userId?: string,
): Promise<{ filename: string; mime: string; buf: Buffer } | null> {
  const cacheKey = userId ?? jobKey;
  const now = Date.now();
  const cached = cvCache.get(cacheKey);
  if (cached && now - cached.at < CV_CACHE_TTL_MS) return cached.cv;
  const res = await fetch(`${APP_URL}/api/worker/cv?jobKey=${encodeURIComponent(jobKey)}`, {
    headers: { Authorization: `Bearer ${WORKER_SECRET}` },
  });
  if (!res.ok) {
    console.log(`[job ${jobKey}] no CV available (${res.status}).`);
    cvCache.set(cacheKey, { cv: null, at: now });
    return null;
  }
  const filename = (res.headers.get('x-filename') || 'CV.pdf').replace(/[^\w.-]+/g, '_');
  const mime = res.headers.get('content-type') || 'application/pdf';
  const buf = Buffer.from(await res.arrayBuffer());
  const cv = { filename, mime, buf };
  cvCache.set(cacheKey, { cv, at: now });
  return cv;
}

/**
 * Download the CV and write it to a temp file so a browser agent (Stagehand
 * owned browser) can pick it up from the local filesystem.
 */
export async function prepareCvForBrowserAgent(
  jobKey: string,
  userId?: string,
): Promise<{ path: string; filename: string } | null> {
  const cv = await fetchCvFile(jobKey, userId);
  if (!cv) return null;
  const safeName = cv.filename.replace(/[^\w.-]+/g, '_') || 'CV.pdf';
  const tmp = path.join(os.tmpdir(), `nexus-stagehand-cv-${jobKey}-${Date.now()}-${safeName}`);
  fs.writeFileSync(tmp, cv.buf);
  cvTempFiles.add(tmp);
  return { path: tmp, filename: safeName };
}

// ── Upload into the page ───────────────────────────────────────────────────

/**
 * Bulletproof CV upload: attach → VERIFY → fall back → verify again.
 * "Uploaded" only counts when the browser can PROVE the file is attached
 * (input.files populated, or the filename visible in the DOM). Three layers:
 *   1. setInputFiles on the detected handles.
 *   2. Fresh sweep of ALL file inputs (incl. hidden ones behind custom widgets).
 *   3. Click an upload/attach button and feed the native file chooser.
 */
export async function uploadCv(
  jobKey: string,
  userId: string | undefined,
  fileHandles: ElementHandle[],
  page?: Page,
): Promise<number> {
  if (fileHandles.length === 0 && !page) return 0;
  const cv = await fetchCvFile(jobKey, userId);
  if (!cv) return 0;
  const tmp = path.join(os.tmpdir(), `nexus-cv-${Date.now()}-${cv.filename}`);
  fs.writeFileSync(tmp, cv.buf);

  const verifyAttached = async (root: Page | import('playwright').Frame): Promise<boolean> =>
    root
      .evaluate((fname) => {
        const inputs = Array.from(document.querySelectorAll('input[type=file]')) as HTMLInputElement[];
        if (inputs.some((i) => i.files && i.files.length > 0)) return true;
        // Custom widgets clear the input after grabbing the file — accept the visible
        // filename (or an uploaded/attached marker next to a file area) as proof.
        const base = fname.replace(/\.[a-z0-9]+$/i, '').slice(0, 18);
        const text = document.body?.innerText || '';
        return (
          text.includes(base) ||
          /uppladdad|bifogad|har laddats upp|uploaded successfully|file attached/i.test(text)
        );
      }, cv.filename)
      .catch(() => false);

  let uploaded = 0;
  try {
    // Layer 1: the handles we already detected.
    for (const h of fileHandles) {
      try {
        await h.setInputFiles(tmp);
        uploaded++;
      } catch {
        /* try the fresh sweep below */
      }
    }
    // Layer 2: nothing verified yet → fresh sweep of every file input on every root
    // (custom widgets hide theirs; setInputFiles works on hidden inputs too).
    if (page && uploaded > 0) await page.waitForTimeout(1200);
    if (
      page &&
      !(await Promise.all(pageRoots(page).map(verifyAttached))).some(Boolean)
    ) {
      for (const root of pageRoots(page)) {
        const fresh = await root.$$('input[type=file]').catch(() => [] as ElementHandle[]);
        for (const h of fresh) {
          try {
            await h.setInputFiles(tmp);
            uploaded++;
          } catch {
            /* keep trying remaining inputs */
          }
        }
      }
      await page.waitForTimeout(1200);
      // Layer 3: still no proof → click an upload/attach control and feed the
      // native file chooser (drag-drop-only zones usually open one on click).
      if (
        !(await Promise.all(pageRoots(page).map(verifyAttached))).some(Boolean)
      ) {
        const trigger = await findAction(page, [
          'ladda upp',
          'bifoga',
          'välj fil',
          'upload',
          'attach',
          'browse',
          'choose file',
          'add file',
          'lägg till fil',
        ]);
        if (trigger) {
          const chooser = page.waitForEvent('filechooser', { timeout: 8000 }).catch(() => null);
          await trigger.click({ timeout: 5000 }).catch(() => {});
          const fc = await chooser;
          if (fc) {
            await fc.setFiles(tmp).catch(() => {});
            uploaded++;
            await page.waitForTimeout(1500);
          }
        }
      }
    }
    // Final truth: only report what the page can prove.
    if (page) {
      const proven = (await Promise.all(pageRoots(page).map(verifyAttached))).some(Boolean);
      if (!proven) {
        console.log(
          `[job ${jobKey}] CV attach not verifiable on page — reporting 0 so the required-CV gate holds.`,
        );
        return 0;
      }
    }
  } finally {
    cvTempFiles.add(tmp);
  }
  return uploaded;
}

// ── Stabilise after upload ─────────────────────────────────────────────────

/**
 * After a CV upload the page often needs a moment to parse the file and
 * enable the "Next" button. Poll until parsing is done or the button appears.
 */
export async function stabilizeAfterCvUpload(
  page: Page,
): Promise<{ radioChecked: number; nextReady: boolean }> {
  let radioChecked = 0;
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    await acceptConsent(page).catch(() => {});
    for (const root of pageRoots(page)) {
      radioChecked += await checkAutonomousRadios(root).catch(() => 0);
    }
    const next = await findAction(page, NEXT_ACTIONS);
    if (next) return { radioChecked, nextReady: true };
    const stillUploading = await page
      .evaluate(() => {
        const body = document.body?.innerText || '';
        const disabledNext = Array.from(document.querySelectorAll('button')).some(
          (button) =>
            /nästa|next|continue|fortsätt/i.test(button.textContent || '') &&
            (button as HTMLButtonElement).disabled,
        );
        return /\b\d{1,3}%\b|laddar|uploading|tolkar|parsing/i.test(body) || disabledNext;
      })
      .catch(() => false);
    if (!stillUploading) break;
    await page.waitForTimeout(1500);
  }
  return { radioChecked, nextReady: Boolean(await findAction(page, NEXT_ACTIONS)) };
}

// ── Signed CV URL (for Skyvern self-hosted) ────────────────────────────────

/**
 * Create a time-limited signed URL so Skyvern (or another external agent) can
 * download the CV without needing cloud storage. The signature is an HMAC of
 * `jobKey.exp` using WORKER_SECRET, valid for 2 hours.
 */
export function signedCvUrl(jobKey: string): string {
  const exp = Math.floor(Date.now() / 1000) + 2 * 60 * 60;
  const sig = crypto
    .createHmac('sha256', WORKER_SECRET)
    .update(`${jobKey}.${exp}`)
    .digest('hex');
  return `${APP_URL}/api/cv-public?jobKey=${encodeURIComponent(jobKey)}&exp=${exp}&sig=${sig}`;
}

/**
 * Upload the CV to Skyvern (cloud or self-hosted). On success returns the
 * S3 URI / presigned URL; on failure falls back to a signed public link so
 * Skyvern's upload action can still download the file at fill time.
 */
export async function uploadCvToSkyvern(
  jobKey: string,
  userId?: string,
): Promise<{ s3Uri?: string; presignedUrl?: string; filename?: string } | null> {
  if (!SKYVERN_ENABLED) return null;
  const cv = await fetchCvFile(jobKey, userId);
  if (!cv) return null;
  try {
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(cv.buf)], { type: cv.mime }), cv.filename);
    const uploaded = await skyvernFetch<{ s3_uri?: string; presigned_url?: string }>(
      '/v1/upload_file',
      { method: 'POST', body: form },
    );
    return {
      s3Uri: uploaded.s3_uri,
      presignedUrl: uploaded.presigned_url,
      filename: cv.filename,
    };
  } catch {
    // Self-host: no cloud storage (NotImplementedError). Give Skyvern a signed
    // public link instead — its upload action downloads from the URL at fill time.
    return { presignedUrl: signedCvUrl(jobKey), filename: cv.filename };
  }
}
