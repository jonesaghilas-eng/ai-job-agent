import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { withUser } from '@/lib/with-tenant';
import { extractCvText } from '@/lib/cv';
import { compileAndPersistProfile } from '@/lib/profile-compiler';
import { logger } from '@/lib/logger';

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
    logger.error('CV parse failed:', { error: error instanceof Error ? error.message : String(error) });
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

  return withUser(async (user) => {
    // The uploaded CV is source evidence. Keep its extracted text and original
    // file unchanged; presentation/scoring uses a separate compiled profile.
    const updated = await prisma.user.update({
      where: { id: user.id },
      data: {
        cv_text: text,
        cv_file: cvBase64,
        cv_filename: file.name,
        cv_mime: file.type || 'application/octet-stream',
      },
    });

  let compiledProfile = '';
  try {
    compiledProfile = await compileAndPersistProfile(updated.id);
  } catch (error) {
    logger.error('CV profile compilation failed:', { error: error instanceof Error ? error.message : String(error) });
  }

    return NextResponse.json({
      success: true,
      filename: file.name,
      length: text.length,
      compiled_profile: compiledProfile,
    });
  });
}
