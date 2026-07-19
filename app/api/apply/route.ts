import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { withUser } from '@/lib/with-tenant';
import { logger } from '@/lib/logger';

/**
 * Approve/reject a drafted application. Transitions are guarded atomically
 * (updateMany with a status condition) so an already-applied or already-rejected
 * job can't be illegally re-transitioned by a stale/duplicate request.
 */
export async function POST(req: Request) {
  try {
    return await withUser(async () => {
    const { jobId, applicationId, action } = await req.json();

    if (!jobId || !action) {
      return NextResponse.json({ success: false, error: 'Missing required fields' }, { status: 400 });
    }

    if (action === 'APPROVE') {
      // Only an approvable job (DRAFTED/APPROVED) may move to APPLIED.
      const result = await prisma.job.updateMany({
        where: { id: jobId, status: { in: ['DRAFTED', 'APPROVED'] } },
        data: { status: 'APPLIED' },
      });
      if (result.count === 0) {
        return NextResponse.json(
          { success: false, error: 'Job is not in an approvable state' },
          { status: 409 },
        );
      }
      if (applicationId) {
        await prisma.application.update({
          where: { id: applicationId },
          data: { status: 'SUBMITTED' },
        });
      }
      return NextResponse.json({ success: true, message: 'Application approved' });
    }

    if (action === 'REJECT') {
      // Reject anything that isn't already terminal.
      const result = await prisma.job.updateMany({
        where: { id: jobId, status: { notIn: ['APPLIED', 'REJECTED'] } },
        data: { status: 'REJECTED' },
      });
      if (result.count === 0) {
        return NextResponse.json(
          { success: false, error: 'Job cannot be rejected from its current state' },
          { status: 409 },
        );
      }
      if (applicationId) {
        await prisma.application.update({
          where: { id: applicationId },
          data: { status: 'REJECTED' },
        });
      }
      return NextResponse.json({ success: true, message: 'Application rejected' });
    }

    return NextResponse.json({ success: false, error: 'Invalid action' }, { status: 400 });
    });
  } catch (error) {
    logger.error('Apply Error:', { error: error instanceof Error ? error.message : String(error) });
    const message = error instanceof Error ? error.message : String(error);
    return NextResponse.json({ success: false, error: message }, { status: 500 });
  }
}
