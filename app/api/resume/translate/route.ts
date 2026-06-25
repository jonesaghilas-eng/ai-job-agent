import { NextResponse } from 'next/server';
import { getCurrentUser } from '@/lib/auth';
import { translateResume } from '@/lib/resume';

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

  const user = await getCurrentUser();
  try {
    const translated = await translateResume(user, body.text, body.language);
    return NextResponse.json({ success: true, translated });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to translate';
    const status = message.includes('API key') ? 400 : 500;
    if (status === 500) console.error('Translate failed:', error);
    return NextResponse.json({ success: false, error: message }, { status });
  }
}
