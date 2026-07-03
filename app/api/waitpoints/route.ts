import { NextResponse } from 'next/server';
import { isHardHumanWaitpoint, listOpenWaitpoints, resolveWaitpoint, WaitpointNotOpenError } from '@/lib/waitpoint';
import { withUser } from '@/lib/with-tenant';
import { prisma } from '@/lib/db';
import { ApplyTaskStatus, refreshApplyRunCounts } from '@/lib/apply/run';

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
      const open = await prisma.waitpoint.findMany({
        where: { status: 'OPEN' },
        select: { id: true, job_key: true, kind: true, prompt: true },
      });
      const soft = open.filter((wp) => !isHardHumanWaitpoint(wp));
      for (const wp of soft) {
        try {
          await resolveWaitpoint({
            id: wp.id,
            resolution: { confirmed: true, mode: 'autopilot_auto_resolved_soft_waitpoint' },
          });
        } catch (error) {
          if (!(error instanceof WaitpointNotOpenError)) throw error;
        }
      }
      const jobKeys = [...new Set(soft.map((wp) => wp.job_key))];
      if (jobKeys.length > 0) {
        const tasks = await prisma.applyTask.findMany({
          where: {
            job_id: { in: jobKeys },
            status: { in: [ApplyTaskStatus.BLOCKED_HUMAN, ApplyTaskStatus.FAILED, ApplyTaskStatus.SUBMIT_UNVERIFIED] },
          },
          select: { id: true, apply_run_id: true },
        });
        if (tasks.length > 0) {
          await prisma.applyTask.updateMany({
            where: { id: { in: tasks.map((task) => task.id) } },
            data: {
              status: ApplyTaskStatus.QUEUED,
              phase: 'AUTOPILOT_AUTO_RESOLVED_SOFT_WAITPOINT',
              next_attempt_at: new Date(),
              lease_until: null,
              worker_id: null,
              last_error: null,
            },
          });
          await Promise.all([...new Set(tasks.map((task) => task.apply_run_id))].map((runId) => refreshApplyRunCounts(runId)));
        }
      }
      const listed = await listOpenWaitpoints();
      const malformed = listed.filter((wp) => !actionableHumanWaitpoint(wp));
      if (malformed.length > 0) {
        await prisma.waitpoint.updateMany({
          where: { id: { in: malformed.map((wp) => wp.id) }, status: 'OPEN' },
          data: {
            status: 'RESOLVED',
            resolution: { confirmed: true, mode: 'autopilot_rejected_empty_waitpoint' },
            resolved_at: new Date(),
          },
        });
        const tasks = await prisma.applyTask.findMany({
          where: {
            job_id: { in: malformed.map((wp) => wp.job_key) },
            status: { in: [ApplyTaskStatus.BLOCKED_HUMAN, ApplyTaskStatus.FAILED, ApplyTaskStatus.SUBMIT_UNVERIFIED] },
          },
          select: { id: true, apply_run_id: true },
        });
        if (tasks.length > 0) {
          await prisma.applyTask.updateMany({
            where: { id: { in: tasks.map((task) => task.id) } },
            data: {
              status: ApplyTaskStatus.QUEUED,
              phase: 'EMPTY_WAITPOINT_REJECTED_RETRY',
              next_attempt_at: new Date(),
              lease_until: null,
              worker_id: null,
              last_error: null,
            },
          });
          await Promise.all([...new Set(tasks.map((task) => task.apply_run_id))].map((runId) => refreshApplyRunCounts(runId)));
        }
      }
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
    console.error('List waitpoints failed:', error);
    return NextResponse.json({ success: false, error: 'Failed to load waitpoints' }, { status: 500 });
  }
}
