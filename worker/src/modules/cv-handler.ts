/**
 * CV handling for the Nexus apply worker.
 *
 * Fetch, cache, and upload the applicant's CV/resume directly from the trusted
 * host into the leased browser. External engines never receive the bytes or a
 * reusable URL for them.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Page, ElementHandle } from 'playwright';
import { pageRoots } from './browser-session.js';
import { findAction, acceptConsent, isCvUploadLabel, NEXT_ACTIONS } from './form-extractor.js';
import { canUploadCv, type AutonomyPolicy } from './autonomy-policy.js';
import type { QueueItem } from './types.js';
import type { BrowserActionBroker, LocalSideEffectGrant } from './browser-action-broker.js';
import { acquireHostSideEffectGrant, completeHostSideEffectGrant } from './side-effect-grants.js';
import { logger } from './logger.js';
const log = logger('cv-handler');

// ── Environment (same contract as index.ts) ────────────────────────────────

const APP_URL = (process.env.APP_URL ?? '').replace(/\/$/, '');
const WORKER_SECRET = process.env.WORKER_SECRET ?? '';

// ── CV cache ───────────────────────────────────────────────────────────────

const CV_CACHE_TTL_MS = 60_000;
const cvCache = new Map<string, { cv: { filename: string; mime: string; buf: Buffer; documentHash: string } | null; at: number }>();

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
): Promise<{ filename: string; mime: string; buf: Buffer; documentHash: string } | null> {
  const cacheKey = `${userId ?? 'unknown'}:${jobKey}`;
  const now = Date.now();
  const cached = cvCache.get(cacheKey);
  if (cached && now - cached.at < CV_CACHE_TTL_MS) return cached.cv;
  const res = await fetch(`${APP_URL}/api/worker/cv?jobKey=${encodeURIComponent(jobKey)}`, {
    headers: { Authorization: `Bearer ${WORKER_SECRET}` },
  });
  if (!res.ok) {
    log.info(`[job ${jobKey}] no CV available (${res.status}).`);
    cvCache.set(cacheKey, { cv: null, at: now });
    return null;
  }
  const filename = (res.headers.get('x-filename') || 'CV.pdf').replace(/[^\w.-]+/g, '_');
  const mime = res.headers.get('content-type') || 'application/pdf';
  const documentHash = res.headers.get('x-nexus-document-hash') ?? '';
  if (!/^[a-f0-9]{64}$/.test(documentHash)) {
    log.info(`[job ${jobKey}] CV response omitted its host document hash.`);
    cvCache.set(cacheKey, { cv: null, at: now });
    return null;
  }
  const buf = Buffer.from(await res.arrayBuffer());
  const cv = { filename, mime, buf, documentHash };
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
  fs.writeFileSync(tmp, cv.buf, { mode: 0o600 });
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
  item: QueueItem,
  fileHandles: ElementHandle[],
  page: Page | undefined,
  broker: BrowserActionBroker,
  autonomyPolicy: AutonomyPolicy | undefined = item.autonomyPolicy,
): Promise<number> {
  if (!canUploadCv(autonomyPolicy)) {
    log.info(`[job ${item.jobKey}] CV upload skipped: cv_upload not consented in autonomy policy.`);
    return 0;
  }
  log.info(`[job ${item.jobKey}] uploadCv entered: fileHandles=${fileHandles.length} page=${Boolean(page)}`);
  if (fileHandles.length === 0 && !page) return 0;
  const cv = await fetchCvFile(item.jobKey, item.userId);
  if (!cv) return 0;
  // If the form extractor missed the CV file input, do a quick fresh sweep
  // before consuming a CV_UPLOAD grant. This avoids dangling consumed grants
  // on pages that do not actually ask for a CV.
  let handles = fileHandles;
  if (handles.length === 0 && page) {
    log.info(`[job ${item.jobKey}] cv-handler fresh sweep: pageUrl=${page.url()}`);
    const diag = await page.evaluate(() => JSON.stringify({
      fileCount: document.querySelectorAll('input[type=file]').length,
      bodyLen: document.body?.innerHTML?.length,
      htmlLen: document.documentElement?.innerHTML?.length,
    })).catch(() => '{}');
    log.info(`[job ${item.jobKey}] cv-handler page diagnostics: ${diag}`);
    for (const root of pageRoots(page)) {
      const fresh = await root.$$('input[type=file]').catch(() => [] as ElementHandle[]);
      log.info(`[job ${item.jobKey}] cv-handler fresh sweep: found ${fresh.length} file input(s)`);
      for (const h of fresh) {
        const fileLabel = await (h as ElementHandle<HTMLInputElement>).evaluate((element) => {
          const text = (node: Element | null) => node?.textContent?.replace(/\s+/g, ' ').trim() || '';
          return [
            element.getAttribute('aria-label'),
            element.id ? text(document.querySelector(`label[for="${CSS.escape(element.id)}"]`)) : '',
            element.id,
            element.getAttribute('name'),
            text(element.closest('label, .field, .form-group, .form-field, div')),
          ].filter(Boolean).join(' ').toLowerCase();
        }).catch(() => '');
        if (isCvUploadLabel(fileLabel)) handles.push(h);
      }
    }
  }
  if (handles.length === 0) {
    log.info(`[job ${item.jobKey}] CV upload skipped: no CV-labelled file input found on the page.`);
    return 0;
  }
  const filePayload = { name: cv.filename, mimeType: cv.mime, buffer: cv.buf };
  let grant: LocalSideEffectGrant | null = null;
  if (page) {
    grant = await acquireHostSideEffectGrant({
      item,
      broker,
      currentUrl: page.url(),
      target: { kind: 'CV_UPLOAD' },
    });
  }
  if (!grant) {
    log.info(`[job ${item.jobKey}] CV upload skipped: a consumed CV_UPLOAD grant was not available.`);
    return 0;
  }
  if (grant.documentHash !== cv.documentHash) {
    await completeHostSideEffectGrant({ item, grant, succeeded: false });
    cvCache.delete(`${item.userId ?? 'unknown'}:${item.jobKey}`);
    log.info(`[job ${item.jobKey}] CV upload skipped: cached document no longer matches the grant snapshot.`);
    return 0;
  }

  const verifyAttached = async (root: Page | import('playwright').Frame): Promise<boolean> =>
    root
      .evaluate((fname) => {
        const inputs = Array.from(document.querySelectorAll('input[type=file]')) as HTMLInputElement[];
        if (inputs.some((input) =>
          Array.from(input.files ?? []).some((file) => file.name === fname),
        )) return true;
        // Custom widgets clear the input after grabbing the file — accept the visible
        // filename (or an uploaded/attached marker next to a file area) as proof.
        const base = fname.replace(/\.[a-z0-9]+$/i, '').slice(0, 18);
        const text = document.body?.innerText || '';
        return (
          base.length >= 4 && text.includes(base)
        );
      }, cv.filename)
      .catch(() => false);

  let uploaded = 0;
  // Layer 1: the handles we already detected.
    for (const h of fileHandles) {
      try {
        await h.setInputFiles(filePayload);
        uploaded++;
        const proven = page ? (await Promise.all(pageRoots(page).map(verifyAttached))).some(Boolean) : false;
        log.info(`[job ${item.jobKey}] setInputFiles on detected handle: verified=${proven} filename=${cv.filename}`);
      } catch (error) {
        log.info(`[job ${item.jobKey}] setInputFiles on detected file handle failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    // Layer 2: nothing verified yet → fresh sweep, but only explicitly
    // CV-labelled controls. Generic file inputs may be photo/portfolio/letter
    // slots and are never safe fallbacks.
    if (page && uploaded > 0) await page.waitForTimeout(1200);
    if (
      page &&
      !(await Promise.all(pageRoots(page).map(verifyAttached))).some(Boolean)
    ) {
      for (const root of pageRoots(page)) {
        const fresh = await root.$$('input[type=file]').catch(() => [] as ElementHandle[]);
        for (const h of fresh) {
          const fileLabel = await (h as ElementHandle<HTMLInputElement>).evaluate((element) => {
            const text = (node: Element | null) => node?.textContent?.replace(/\s+/g, ' ').trim() || '';
            return [
              element.getAttribute('aria-label'),
              element.id ? text(document.querySelector(`label[for="${CSS.escape(element.id)}"]`)) : '',
              element.id,
              element.getAttribute('name'),
              text(element.closest('label, .field, .form-group, .form-field, div')),
            ].filter(Boolean).join(' ').toLowerCase();
          }).catch(() => '');
          if (!isCvUploadLabel(fileLabel)) continue;
          log.info(`[job ${item.jobKey}] fresh sweep candidate: label="${fileLabel}"`);
          try {
            await h.setInputFiles(filePayload);
            uploaded++;
          } catch (error) {
            log.info(`[job ${item.jobKey}] setInputFiles on fresh sweep failed: ${error instanceof Error ? error.message : String(error)}`);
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
          'ladda upp cv',
          'bifoga cv',
          'välj cv',
          'upload cv',
          'upload resume',
          'attach resume',
          'choose resume',
          'add resume',
        ]);
        if (trigger) {
          const chooser = page.waitForEvent('filechooser', { timeout: 8000 }).catch(() => null);
          await trigger.click({ timeout: 5000 }).catch(() => {});
          const fc = await chooser;
          if (fc) {
            await fc.setFiles([filePayload]).catch(() => {});
            uploaded++;
            await page.waitForTimeout(1500);
          }
        }
      }
    }
    // Final truth: only report what the page can prove.
    if (page) {
      const proven = (await Promise.all(pageRoots(page).map(verifyAttached))).some(Boolean);
      log.info(`[job ${item.jobKey}] final CV verify: proven=${proven} filename=${cv.filename} uploaded=${uploaded}`);
      if (!proven) {
        log.info(`[job ${item.jobKey}] CV attach not verifiable on page — reporting 0 so the required-CV gate holds.`);
        await completeHostSideEffectGrant({ item, grant, succeeded: false });
        return 0;
      }
    }
  await completeHostSideEffectGrant({ item, grant, succeeded: uploaded > 0 });
  return uploaded;
}

// ── Stabilise after upload ─────────────────────────────────────────────────

/**
 * After a CV upload the page often needs a moment to parse the file and
 * enable the "Next" button. Poll until parsing is done or the button appears.
 */
export async function stabilizeAfterCvUpload(
  page: Page,
  broker: BrowserActionBroker,
): Promise<{ radioChecked: number; nextReady: boolean }> {
  const radioChecked = 0;
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    await acceptConsent(page, broker).catch(() => {});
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
