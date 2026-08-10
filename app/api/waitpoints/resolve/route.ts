import { NextResponse } from 'next/server';
import {
  parseWaitpointTaskBinding,
  resolveWaitpoint,
  resolveWaitpointBoundToTask,
  StaleWaitpointTaskBindingError,
  WaitpointNotOpenError,
} from '@/lib/waitpoint';
import { withUser } from '@/lib/with-tenant';
import { prisma } from '@/lib/db';
import { refreshApplyRunCounts, resumeParentAutopilotRuns } from '@/lib/apply/run';
import { logger } from '@/lib/logger';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Resolve a waitpoint (the human's one-tap commit / answer). State-guarded:
 * resolving an already-resolved or expired waitpoint returns 409 rather than
 * re-running the downstream effect.
 */
export async function POST(req: Request) {
  let body: { id?: string; resolution?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }
  if (!body.id) {
    return NextResponse.json({ success: false, error: 'Missing waitpoint id' }, { status: 400 });
  }

  // resolution must be a plain JSON object (reject primitives/arrays); default it.
  const isPlainObject = (v: unknown): v is Record<string, unknown> =>
    typeof v === 'object' && v !== null && !Array.isArray(v);
  if (body.resolution !== undefined && !isPlainObject(body.resolution)) {
    return NextResponse.json({ success: false, error: 'resolution must be an object' }, { status: 400 });
  }

  try {
    return await withUser(async (user) => {
      const current = await prisma.waitpoint.findFirst({
        where: { id: body.id!, user_id: user.id },
      });
      if (!current) throw new WaitpointNotOpenError(body.id!, null);
      if (current.kind === 'ANSWER_QUESTION') {
        return NextResponse.json({
          success: false,
          error: 'ANSWER_QUESTION_REQUIRES_TASK_BOUND_ANSWER_ROUTE',
        }, { status: 409 });
      }

      const resolution = (body.resolution ?? { confirmed: true }) as object;
      const binding = parseWaitpointTaskBinding(current.prompt);
      if (current.kind === 'SOLVE_CAPTCHA' && !binding) {
        return NextResponse.json({ success: false, error: 'WAITPOINT_TASK_BINDING_REQUIRED' }, { status: 409 });
      }

      if (binding && (current.kind === 'SOLVE_CAPTCHA' || current.kind === 'CONFIRM_SUBMIT')) {
        const resolved = await resolveWaitpointBoundToTask({
          id: current.id,
          userId: user.id,
          resolution,
          binding,
        });
        await resumeParentAutopilotRuns([resolved.applyRunId]);
        await refreshApplyRunCounts(resolved.applyRunId);
        return NextResponse.json({ success: true, waitpoint: resolved.waitpoint });
      }

      // A pre-authorized CONFIRM_SUBMIT or an APPROVE_DRAFT has no parked
      // browser task. Resolving it must not requeue any task by job id.
      const waitpoint = await resolveWaitpoint({ id: current.id, resolution });
      return NextResponse.json({ success: true, waitpoint });
    });
  } catch (error) {
    if (error instanceof WaitpointNotOpenError) {
      if (error.currentStatus === 'RESOLVED') {
        return NextResponse.json({ success: true, alreadyResolved: true });
      }
      return NextResponse.json(
        { success: false, error: error.message, status: error.currentStatus },
        { status: 409 },
      );
    }
    if (error instanceof StaleWaitpointTaskBindingError) {
      return NextResponse.json({ success: false, error: error.message }, { status: 409 });
    }
    logger.error('Resolve waitpoint failed:', { error: error instanceof Error ? error.message : String(error) });
    return NextResponse.json({ success: false, error: 'Failed to resolve waitpoint' }, { status: 500 });
  }
}
