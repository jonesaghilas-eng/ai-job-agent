import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { withUser } from '@/lib/with-tenant';
import { logger } from '@/lib/logger';

/**
 * Reject a drafted application. A legacy APPROVE request is intentionally
 * rejected because only the central submission executor may create submitted
 * state from qualified evidence.
 */
export async function POST(req: Request) {
  try {
    return await withUser(async (user) => {
    const { jobId, applicationId, action } = await req.json();

    if (!jobId || !action) {
      return NextResponse.json({ success: false, error: 'Missing required fields' }, { status: 400 });
    }

    if (action === 'APPROVE') {
      return NextResponse.json({
        success: false,
        error: 'UNVERIFIED_MANUAL_SUBMIT_STATUS_DISABLED',
        replacement: '/api/v1/commands (APPLY)',
      }, { status: 409 });
    }

    if (action === 'REJECT') {
      // Reject anything that isn't already terminal.
      const result = await prisma.job.updateMany({
        where: { id: jobId, user_id: user.id, status: { notIn: ['APPLIED', 'REJECTED'] } },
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
          where: { id: applicationId, user_id: user.id },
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
