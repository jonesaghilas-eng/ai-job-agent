import { NextResponse } from 'next/server';
import { withUser } from '@/lib/with-tenant';
import { translateResume } from '@/lib/resume';
import { logger } from '@/lib/logger';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/** Translate résumé / cover-letter text into another language, preserving structure. */
export async function POST(req: Request) {
  let body: { text?: string; language?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }
  if (!body.text?.trim() || !body.language?.trim()) {
    return NextResponse.json({ success: false, error: 'Require text and language' }, { status: 400 });
  }

  try {
    return await withUser((user) => translateResume(user, body.text!, body.language!)
      .then((translated) => NextResponse.json({ success: true, translated })));
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to translate';
    const status = /disabled|ungrounded|API key/i.test(message) ? 400 : 500;
    if (status === 500) logger.error('Translate failed:', { error: error instanceof Error ? error.message : String(error) });
    return NextResponse.json({ success: false, error: message }, { status });
  }
}
