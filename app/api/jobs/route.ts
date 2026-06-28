import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { withUser } from '@/lib/with-tenant';

export async function GET() {
  try {
    return await withUser(async (user) => {
    const jobs = await prisma.job.findMany({
      where: { user_id: user.id },
      include: {
        applications: true,
      },
      orderBy: {
        created_at: 'desc',
      }
    });

    return NextResponse.json({ success: true, jobs });
    });
  } catch (error) {
    console.error("Error fetching jobs:", error);
    const message = error instanceof Error ? error.message : String(error);
    return NextResponse.json({ success: false, error: message }, { status: 500 });
  }
}
