import { NextResponse } from 'next/server';
import { z } from 'zod';
import { addJobsToApplicationQueue } from '@/lib/autopilot/queue';
import { createAutomationSession } from '@/lib/autopilot/sessions';
import { withUser } from '@/lib/with-tenant';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const commandSchema = z.discriminatedUnion('command', [
  z.object({
    command: z.literal('SEARCH'),
    payload: z.object({
      durationMinutes: z.number().int().min(1).max(480).default(60),
      goal: z.string().trim().max(500).optional(),
      instructions: z.string().trim().max(4_000).optional(),
    }).optional(),
  }),
  z.object({
    command: z.literal('APPLY'),
    payload: z.object({
      jobIds: z.array(z.string().min(1).max(160)).min(1).max(100).optional(),
      durationMinutes: z.number().int().min(1).max(480).default(60),
      goal: z.string().trim().max(500).optional(),
      instructions: z.string().trim().max(4_000).optional(),
    }).optional(),
  }),
  z.object({
    command: z.literal('RUN_SESSION'),
    payload: z.object({
      mode: z.enum(['FETCH', 'APPLY']),
      durationMinutes: z.number().int().min(1).max(480).default(60),
      goal: z.string().trim().max(500).optional(),
      instructions: z.string().trim().max(4_000).optional(),
    }),
  }),
]);

export async function POST(req: Request) {
  const parsed = commandSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ success: false, error: 'Ogiltigt kommando', issues: parsed.error.flatten() }, { status: 400 });
  }
  const idempotencyKey = req.headers.get('idempotency-key')?.trim() ?? '';
  if (!/^[A-Za-z0-9._:-]{8,200}$/.test(idempotencyKey)) {
    return NextResponse.json({ success: false, error: 'Idempotency-Key krävs för kommandon' }, { status: 400 });
  }
  const { command, payload } = parsed.data;

  return withUser(async (user) => {
    try {
      const mode = command === 'SEARCH' ? 'FETCH' : command === 'APPLY' ? 'APPLY' : payload.mode;
      if (command === 'APPLY' && payload?.jobIds?.length) {
        await addJobsToApplicationQueue({ user, jobIds: payload.jobIds, manual: true });
      }
      const session = await createAutomationSession({
        user,
        mode,
        durationMinutes: payload?.durationMinutes,
        goal: payload?.goal,
        instructions: payload?.instructions,
        idempotencyKey,
      });
      return NextResponse.json({
        success: true,
        durable: true,
        missionType: mode,
        session,
      }, { status: 202 });
    } catch (error) {
      const code = error instanceof Error ? error.message : 'COMMAND_FAILED';
      const status = ['AUTOMATION_SESSION_ALREADY_ACTIVE', 'APPLICATION_QUEUE_EMPTY'].includes(code) ? 409
        : ['AUTONOMY_DISABLED', 'AUTONOMY_PAUSED', 'GLOBAL_PAUSE_ACTIVE', 'AUTONOMY_BUDGET_DISABLED', 'VERIFIED_CANDIDATE_FACTS_REQUIRED', 'PROFILE_FETCH_NOT_READY', 'PROFILE_APPLY_NOT_READY'].includes(code) ? 422
          : 500;
      return NextResponse.json({ success: false, error: code }, { status });
    }
  });
}
