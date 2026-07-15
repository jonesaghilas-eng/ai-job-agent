import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { withUser } from '@/lib/with-tenant';

/** Fetch a single job's full description (on-demand for the job drawer). */
export async function GET(
  _req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    return await withUser(async (user) => {
      const { id } = await params;
      const job = await prisma.job.findFirst({
        where: { id, user_id: user.id },
        select: { id: true, description: true, url: true },
      });
      if (!job) {
        return NextResponse.json({ success: false, error: 'Not found' }, { status: 404 });
      }
      return NextResponse.json({ success: true, job });
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return NextResponse.json({ success: false, error: message }, { status: 500 });
  }
}
