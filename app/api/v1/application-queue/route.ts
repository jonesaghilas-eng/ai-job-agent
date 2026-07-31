import { NextResponse } from 'next/server';
import { z } from 'zod';
import { addJobsToApplicationQueue, listApplicationQueue, removeApplicationQueueItem } from '@/lib/autopilot/queue';
import { withUser } from '@/lib/with-tenant';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET() {
  return withUser(async (user) => NextResponse.json({
    success: true,
    items: await listApplicationQueue(user.id),
  }, { headers: { 'Cache-Control': 'no-store' } }));
}

const addSchema = z.object({
  jobIds: z.array(z.string().min(1).max(160)).min(1).max(100),
  discoveryRunId: z.string().min(1).max(160).optional(),
  manual: z.boolean().default(false),
});

export async function POST(req: Request) {
  const parsed = addSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ success: false, error: 'Ogiltig köläggning', issues: parsed.error.flatten() }, { status: 400 });
  return withUser(async (user) => NextResponse.json({
    success: true,
    results: await addJobsToApplicationQueue({ user, ...parsed.data }),
  }, { status: 201 }));
}

const deleteSchema = z.object({ itemId: z.string().min(1).max(160) });

export async function DELETE(req: Request) {
  const parsed = deleteSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ success: false, error: 'Ogiltig köpost' }, { status: 400 });
  return withUser(async (user) => {
    const result = await removeApplicationQueueItem(user.id, parsed.data.itemId);
    return result.count === 1
      ? NextResponse.json({ success: true })
      : NextResponse.json({ success: false, error: 'Köposten kan inte tas bort i nuvarande status' }, { status: 409 });
  });
}
