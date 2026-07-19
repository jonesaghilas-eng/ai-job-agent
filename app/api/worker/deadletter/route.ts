import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { withJobOwner } from '@/lib/worker-scope';
import { recordEvent, JobEventType } from '@/lib/events';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { logger } from '@/lib/logger';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function externalizeScreenshot(jobKey: string, diagnostics: Record<string, unknown>): Promise<Record<string, unknown>> {
  const next = { ...diagnostics };
  const screenshot = typeof next.screenshot === 'string' ? next.screenshot : null;
  delete next.screenshot;
  if (!screenshot) return next;
  const match = screenshot.match(/^data:image\/(jpeg|png);base64,([\s\S]+)$/);
  if (!match) return next;
  const buffer = Buffer.from(match[2], 'base64');
  if (buffer.length === 0 || buffer.length > 600_000) return next;
  const directory = path.join(os.homedir(), '.nexus-data', 'diagnostics');
  await fs.mkdir(directory, { recursive: true });
  const extension = match[1] === 'png' ? 'png' : 'jpg';
  const filename = `${jobKey.replace(/[^a-zA-Z0-9-]/g, '')}-${Date.now()}.${extension}`;
  await fs.writeFile(path.join(directory, filename), buffer);
  next.screenshotPath = `.nexus-data/diagnostics/${filename}`;
  next.screenshotBytes = buffer.length;
  return next;
}

/**
 * The worker tried hard (retries/fallbacks) and still couldn't finish a job. It
 * records a DeadLetter with full diagnostics (url, step it died on, fill stats,
 * the error) so the failure is never silently lost — it's a patch queue: inspect
 * the rows, fix the worker, retry. Also surfaces an ERROR in the live feed.
 */
export async function POST(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;

  let body: { jobKey?: string; step?: string; error?: string; diagnostics?: Record<string, unknown> };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }
  if (!body.jobKey || !body.error) {
    return NextResponse.json({ success: false, error: 'Missing jobKey or error' }, { status: 400 });
  }

  try {
    await withJobOwner(body.jobKey, async () => {
      const diagnostics = await externalizeScreenshot(body.jobKey!, body.diagnostics ?? {});
      await prisma.deadLetter.create({
        data: {
          task_type: 'BROWSER_APPLY',
          payload: { jobKey: body.jobKey, step: body.step ?? null, ...diagnostics },
          attempts: 1,
          last_error: body.error ?? null,
        },
      });
      await recordEvent({
        jobKey: body.jobKey!,
        type: JobEventType.ERROR,
        payload: { step: body.step ?? 'apply', detail: body.error },
        source: 'worker',
      });
    });
  } catch (e) {
    logger.error('worker/deadletter failed:', { error: e instanceof Error ? e.message : String(e) });
    return NextResponse.json({ success: false, error: 'failed to record' }, { status: 500 });
  }
  return NextResponse.json({ success: true });
}
