/**
 * POST /api/local/open-browser
 *
 * Opens a Google OAuth authorization URL on the user's Mac, preferring Google
 * Chrome over the system default browser. Used by the pre-auth sign-in flow:
 * the default browser (e.g. Safari) may be signed into the wrong Google
 * account with no easy way to switch, while Chrome typically holds the
 * account the user actually works with.
 *
 * The URL allowlist is intentionally narrow — this must never become a
 * generic "open any URL" primitive.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { NextResponse } from 'next/server';
import { z } from 'zod';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const exec = promisify(execFile);

const ALLOWED_HOSTS = new Set(['accounts.google.com']);

const bodySchema = z.object({
  url: z.string().url().max(4096),
});

function isAllowedUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'https:' && ALLOWED_HOSTS.has(parsed.hostname);
  } catch {
    return false;
  }
}

export async function POST(request: Request) {
  const parsed = bodySchema.safeParse(await request.json().catch(() => ({})));
  if (!parsed.success || !isAllowedUrl(parsed.data.url)) {
    return NextResponse.json({ ok: false, error: 'URL_NOT_ALLOWED' }, { status: 400 });
  }
  const url = parsed.data.url;

  try {
    // LaunchServices resolves "Google Chrome" whether it lives in
    // /Applications or ~/Applications; fall back to the default browser.
    await exec('/usr/bin/open', ['-a', 'Google Chrome', url], { timeout: 5000 });
    return NextResponse.json({ ok: true, browser: 'chrome' });
  } catch {
    try {
      await exec('/usr/bin/open', [url], { timeout: 5000 });
      return NextResponse.json({ ok: true, browser: 'default' });
    } catch {
      return NextResponse.json({ ok: false, error: 'OPEN_FAILED' }, { status: 500 });
    }
  }
}
