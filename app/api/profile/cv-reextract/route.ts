import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { withUser } from '@/lib/with-tenant';
import { extractCvText } from '@/lib/cv';
import { logger } from '@/lib/logger';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 30;

/** Re-read the exact locally stored original CV after extractor improvements. */
export async function POST() {
  return withUser(async (user) => {
    if (!user.cv_file || !user.cv_filename) {
      return NextResponse.json({ success: false, error: 'NO_ORIGINAL_CV_FILE' }, { status: 409 });
    }
    try {
      const text = await extractCvText(
        new Uint8Array(Buffer.from(user.cv_file, 'base64')),
        user.cv_mime ?? 'application/octet-stream',
        user.cv_filename,
      );
      if (text.length < 30) {
        return NextResponse.json({ success: false, error: 'CV_TEXT_TOO_SHORT' }, { status: 422 });
      }
      await prisma.user.update({ where: { id: user.id }, data: { cv_text: text } });
      return NextResponse.json({ success: true, length: text.length });
    } catch (error) {
      logger.error('Stored CV re-extraction failed:', { error: error instanceof Error ? error.message : String(error) });
      return NextResponse.json({ success: false, error: 'CV_REEXTRACTION_FAILED' }, { status: 422 });
    }
  });
}
