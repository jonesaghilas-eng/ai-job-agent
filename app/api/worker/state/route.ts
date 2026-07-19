import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { setOperator } from '@/lib/tenant';
import { logger } from '@/lib/logger';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;
  setOperator();

  const key = new URL(req.url).searchParams.get('key');
  if (!key) {
    return NextResponse.json({ success: false, error: 'Missing key' }, { status: 400 });
  }

  try {
    const row = await prisma.workerState.findUnique({ where: { key } });
    const value = row ? JSON.parse(row.value) : null;
    return NextResponse.json({ success: true, value });
  } catch (e) {
    logger.error('worker/state GET failed:', { error: e instanceof Error ? e.message : String(e) });
    return NextResponse.json({ success: false, error: 'Failed to load worker state' }, { status: 500 });
  }
}

export async function POST(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;
  setOperator();

  let body: { key?: string; value?: unknown } = {};
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }

  if (!body.key) {
    return NextResponse.json({ success: false, error: 'Missing key' }, { status: 400 });
  }

  try {
    await prisma.workerState.upsert({
      where: { key: body.key },
      update: { value: JSON.stringify(body.value ?? null) },
      create: { key: body.key, value: JSON.stringify(body.value ?? null) },
    });
    return NextResponse.json({ success: true });
  } catch (e) {
    logger.error('worker/state POST failed:', { error: e instanceof Error ? e.message : String(e) });
    return NextResponse.json({ success: false, error: 'Failed to save worker state' }, { status: 500 });
  }
}

export async function DELETE(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;
  setOperator();

  let body: { key?: string } = {};
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }

  if (!body.key) {
    return NextResponse.json({ success: false, error: 'Missing key' }, { status: 400 });
  }

  try {
    await prisma.workerState.deleteMany({ where: { key: body.key } });
    return NextResponse.json({ success: true });
  } catch (e) {
    logger.error('worker/state DELETE failed:', { error: e instanceof Error ? e.message : String(e) });
    return NextResponse.json({ success: false, error: 'Failed to delete worker state' }, { status: 500 });
  }
}
