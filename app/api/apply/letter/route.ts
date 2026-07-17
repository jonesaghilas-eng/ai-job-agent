import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { withUser } from '@/lib/with-tenant';
import { createHash } from 'node:crypto';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Edit a drafted cover letter inline before applying. Scoped to the user. */
export async function POST(req: Request) {
  let body: { applicationId?: string; coverLetter?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }
  if (!body.applicationId || typeof body.coverLetter !== 'string') {
    return NextResponse.json({ success: false, error: 'Require applicationId and coverLetter' }, { status: 400 });
  }
  const coverLetter = body.coverLetter;
  return withUser(async () => {
    // updateMany is tenant-scoped (user_id injected) so a user can only edit their own.
    const res = await prisma.application.updateMany({
      where: { id: body.applicationId },
      data: {
        cover_letter: coverLetter,
        // Manual text is allowed as a draft, but the previous model artifact
        // provenance no longer describes it. Autonomous send must regenerate a
        // grounded letter before use.
        critique_json: JSON.stringify({
          groundingStatus: 'MANUAL_EDIT_REQUIRES_REGROUNDING',
          documentHash: createHash('sha256').update(coverLetter).digest('hex'),
          provenance: null,
        }),
        status: 'DRAFTED',
      },
    });
    if (res.count === 0) return NextResponse.json({ success: false, error: 'Not found' }, { status: 404 });
    return NextResponse.json({ success: true });
  });
}
