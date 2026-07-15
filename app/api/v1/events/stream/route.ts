import { NextResponse } from 'next/server';
import { getCurrentUser } from '@/lib/auth';
import { prisma } from '@/lib/db';
import { runWithTenant } from '@/lib/tenant';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const encoder = new TextEncoder();

async function readEvents(userId: string, runId: string, cursor: number) {
  return runWithTenant(userId, () => prisma.jobEvent.findMany({
    where: { user_id: userId, run_id: runId, sequence: { gt: cursor } },
    orderBy: [{ sequence: 'asc' }, { occurred_at: 'asc' }],
    take: 250,
  }));
}

export async function GET(req: Request) {
  const user = await getCurrentUser();
  const url = new URL(req.url);
  const runId = url.searchParams.get('runId');
  const headerCursor = Number(req.headers.get('last-event-id') ?? '0');
  const queryCursor = Number(url.searchParams.get('cursor') ?? '0');
  const initialCursor = Math.max(0, Number.isFinite(headerCursor) ? headerCursor : 0, Number.isFinite(queryCursor) ? queryCursor : 0);
  if (!runId) return NextResponse.json({ success: false, error: 'runId krävs' }, { status: 400 });
  const ownedRun = await runWithTenant(user.id, () => prisma.autopilotRun.count({ where: { id: runId, user_id: user.id } }));
  if (!ownedRun) return NextResponse.json({ success: false, error: 'Uppdraget hittades inte' }, { status: 404 });

  if (url.searchParams.get('format') === 'json') {
    const events = await readEvents(user.id, runId, initialCursor);
    return NextResponse.json({
      success: true,
      events,
      nextCursor: events.at(-1)?.sequence ?? initialCursor,
    }, { headers: { 'Cache-Control': 'no-store' } });
  }

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let cursor = initialCursor;
      let closed = false;
      const close = () => {
        if (closed) return;
        closed = true;
        try { controller.close(); } catch { /* connection already closed */ }
      };
      req.signal.addEventListener('abort', close, { once: true });

      void (async () => {
        const deadline = Date.now() + 25_000;
        controller.enqueue(encoder.encode(`retry: 1500\n: nexus-event-stream\n\n`));
        while (!closed && Date.now() < deadline) {
          const events = await readEvents(user.id, runId, cursor).catch(() => []);
          for (const event of events) {
            if (closed) break;
            cursor = Math.max(cursor, event.sequence ?? cursor);
            controller.enqueue(encoder.encode(
              `id: ${cursor}\nevent: worker-event\ndata: ${JSON.stringify(event)}\n\n`,
            ));
          }
          if (!events.length && !closed) controller.enqueue(encoder.encode(`: heartbeat ${Date.now()}\n\n`));
          await new Promise((resolve) => setTimeout(resolve, 1_000));
        }
        close();
      })().catch((error) => {
        if (!closed) {
          controller.enqueue(encoder.encode(`event: stream-error\ndata: ${JSON.stringify({ code: 'EVENT_STREAM_FAILED', message: error instanceof Error ? error.message : String(error) })}\n\n`));
        }
        close();
      });
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    },
  });
}
