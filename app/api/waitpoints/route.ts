import { NextResponse } from 'next/server';
import { listOpenWaitpoints } from '@/lib/waitpoint';
import { withUser } from '@/lib/with-tenant';
import { prisma } from '@/lib/db';
import { logger } from '@/lib/logger';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function promptObject(prompt: unknown): Record<string, unknown> {
  return prompt && typeof prompt === 'object' ? prompt as Record<string, unknown> : {};
}

function actionableHumanWaitpoint(wp: { kind: string; prompt: unknown }) {
  const prompt = promptObject(wp.prompt);
  if (wp.kind === 'SOLVE_CAPTCHA') return Boolean(prompt.liveViewUrl) || Boolean(prompt.summary);
  if (wp.kind === 'CONFIRM_SUBMIT') return false;
  if (wp.kind !== 'ANSWER_QUESTION') return false;
  const missing = Array.isArray(prompt.missing) ? prompt.missing : [];
  if (missing.length > 0) return true;
  return Boolean(prompt.liveViewUrl);
}

/** Open waitpoints awaiting a human — the review queue's pause list. */
export async function GET() {
  try {
    return await withUser(async () => {
      const listed = await listOpenWaitpoints();
      // Important: this route must be read-only. It is polled by the UI and must
      // never resolve/requeue waitpoints as a side effect; doing that here caused
      // Prisma transaction timeouts when the page loaded under worker pressure.
      // Soft/malformed cleanup belongs to worker maintenance endpoints.
      const waitpoints = listed.filter(actionableHumanWaitpoint);
      const jobs = await prisma.job.findMany({
        where: { id: { in: [...new Set(waitpoints.map((wp) => wp.job_key))] } },
        select: { id: true, title: true, company: true, status: true, apply_target: true, url: true },
      });
      const jobById = new Map(jobs.map((job) => [job.id, job]));
      return NextResponse.json({
        success: true,
        waitpoints: waitpoints.map((wp) => ({
          ...wp,
          job: jobById.get(wp.job_key) ?? null,
        })),
      });
    });
  } catch (error) {
    logger.error('List waitpoints failed:', { error: error instanceof Error ? error.message : String(error) });
    return NextResponse.json({ success: false, error: 'Failed to load waitpoints' }, { status: 500 });
  }
}
