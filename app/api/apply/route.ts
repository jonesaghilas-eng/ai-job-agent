import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';

export async function POST(req: Request) {
  try {
    const { jobId, applicationId, action } = await req.json();

    if (!jobId || !action) {
      return NextResponse.json({ success: false, error: "Missing required fields" }, { status: 400 });
    }

    if (action === 'APPROVE') {
      // Mark job as APPLIED
      await prisma.job.update({
        where: { id: jobId },
        data: { status: 'APPLIED' }
      });

      if (applicationId) {
        // Mark application as SUBMITTED (manually approved)
        await prisma.application.update({
          where: { id: applicationId },
          data: { status: 'SUBMITTED' }
        });
      }

      return NextResponse.json({ success: true, message: "Application Approved" });
    } else if (action === 'REJECT') {
      // Mark job as REJECTED
      await prisma.job.update({
        where: { id: jobId },
        data: { status: 'REJECTED' }
      });

      if (applicationId) {
        await prisma.application.update({
          where: { id: applicationId },
          data: { status: 'REJECTED' }
        });
      }

      return NextResponse.json({ success: true, message: "Application Rejected" });
    }

    return NextResponse.json({ success: false, error: "Invalid action" }, { status: 400 });
  } catch (error) {
    console.error("Apply Error:", error);
    const message = error instanceof Error ? error.message : String(error);
    return NextResponse.json({ success: false, error: message }, { status: 500 });
  }
}
