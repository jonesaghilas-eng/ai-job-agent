import { NextResponse } from 'next/server';
import { getCurrentUser } from '@/lib/auth';
import { importText } from '@/lib/profile';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Import pasted text (e.g. a LinkedIn profile) into experience nodes. No AI/key needed. */
export async function POST(req: Request) {
  let body: { text?: string; source?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }
  if (!body.text?.trim()) {
    return NextResponse.json({ success: false, error: 'Paste some text to import' }, { status: 400 });
  }
  const user = await getCurrentUser();
  const count = await importText(user.id, body.text, body.source ?? 'import');
  return NextResponse.json({ success: true, count });
}
