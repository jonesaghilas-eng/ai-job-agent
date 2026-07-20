import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { withUser } from '@/lib/with-tenant';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const listQuerySchema = z.object({
  discoveryRunId: z.string().optional(),
  status: z.enum(['SHORTLISTED', 'APPLIED', 'DISMISSED']).optional(),
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

export async function GET(req: NextRequest) {
  const params = Object.fromEntries(req.nextUrl.searchParams.entries());
  const parsed = listQuerySchema.safeParse(params);
  if (!parsed.success) {
    return NextResponse.json({ success: false, error: 'Invalid query', issues: parsed.error.flatten() }, { status: 400 });
  }
  return withUser(async (user) => {
    const { discoveryRunId, status, cursor, limit } = parsed.data;
    const where: Prisma.ShortlistEntryWhereInput = { user_id: user.id };
    if (discoveryRunId) where.discovery_run_id = discoveryRunId;
    if (status) where.status = status;
    if (cursor) where.created_at = { lt: new Date(cursor) };

    const entries = await prisma.shortlistEntry.findMany({
      where,
      orderBy: { created_at: 'desc' },
      take: limit + 1,
    });

    const hasMore = entries.length > limit;
    const items = hasMore ? entries.slice(0, limit) : entries;
    const nextCursor = hasMore ? items[items.length - 1].created_at.toISOString() : null;

    return NextResponse.json(
      { success: true, shortlist: items, nextCursor },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  });
}
