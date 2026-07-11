import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getCurrentUser } from '@/lib/auth';
import { extractCvText } from '@/lib/cv';
import { polishCvText } from '@/lib/cv-polish';
import { resolveLlmForUser } from '@/lib/ai-tasks';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 30;

const MAX_BYTES = 8_000_000; // 8 MB

/** Upload a CV file (PDF/DOCX/text) → extract text → store as the user's cv_text. */
export async function POST(req: Request) {
  let file: File | null = null;
  try {
    const form = await req.formData();
    const f = form.get('file');
    if (f instanceof File) file = f;
  } catch {
    return NextResponse.json({ success: false, error: 'Expected a file upload' }, { status: 400 });
  }
  if (!file) return NextResponse.json({ success: false, error: 'No file provided' }, { status: 400 });

  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.length === 0) return NextResponse.json({ success: false, error: 'Empty file' }, { status: 400 });
  if (bytes.length > MAX_BYTES) {
    return NextResponse.json({ success: false, error: 'File too large (max 8 MB)' }, { status: 413 });
  }

  // Capture the file as base64 BEFORE parsing — extractCvText (unpdf) can detach
  // the underlying ArrayBuffer, which would leave the stored file empty.
  const cvBase64 = Buffer.from(bytes).toString('base64');

  let text: string;
  try {
    text = await extractCvText(bytes, file.type, file.name);
  } catch (error) {
    console.error('CV parse failed:', error);
    return NextResponse.json(
      { success: false, error: "Couldn't read that file — try a PDF/DOCX export, or paste the text." },
      { status: 422 },
    );
  }
  if (!text || text.length < 30) {
    return NextResponse.json(
      { success: false, error: 'Got almost no text from that file — paste your CV instead.' },
      { status: 422 },
    );
  }

  const user = await getCurrentUser();
  // Raw PDF text layers are often one glued run without structure ("profilen
  // ser katastrofal ut") — polish before storing so every downstream consumer
  // (profile view, scoring, cover letters) sees a clean CV.
  const llm = await resolveLlmForUser(user);
  const { text: polishedText } = await polishCvText(text, llm ? llm.score : null);
  await prisma.user.update({
    where: { id: user.id },
    data: {
      cv_text: polishedText,
      // Keep the original file so applications attach the candidate's real CV.
      cv_file: cvBase64,
      cv_filename: file.name,
      cv_mime: file.type || 'application/octet-stream',
    },
  });
  return NextResponse.json({ success: true, filename: file.name, length: text.length });
}
