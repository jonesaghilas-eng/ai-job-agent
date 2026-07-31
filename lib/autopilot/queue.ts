import type { Prisma, User } from '@prisma/client';
import { prisma } from '@/lib/db';
import { evaluateLocalEligibility } from './eligibility';

export async function listApplicationQueue(userId: string) {
  const rows = await prisma.applicationQueueItem.findMany({
    where: { user_id: userId },
    orderBy: [{ position: 'asc' }, { added_at: 'asc' }],
  });
  const jobIds = rows.map((row) => row.job_id);
  const jobs = jobIds.length
    ? await prisma.job.findMany({ where: { user_id: userId, id: { in: jobIds } } })
    : [];
  const assessments = rows.some((row) => row.assessment_id)
    ? await prisma.jobAssessment.findMany({
        where: { user_id: userId, id: { in: rows.flatMap((row) => row.assessment_id ? [row.assessment_id] : []) } },
      })
    : [];
  const jobById = new Map(jobs.map((job) => [job.id, job]));
  const assessmentById = new Map(assessments.map((assessment) => [assessment.id, assessment]));
  return rows.map((row) => ({ ...row, job: jobById.get(row.job_id) ?? null, assessment: row.assessment_id ? assessmentById.get(row.assessment_id) ?? null : null }));
}

export async function addJobsToApplicationQueue(args: {
  user: User;
  jobIds: string[];
  discoveryRunId?: string | null;
  manual?: boolean;
}) {
  const jobIds = [...new Set(args.jobIds.filter(Boolean))];
  const jobs = await prisma.job.findMany({ where: { user_id: args.user.id, id: { in: jobIds } } });
  const currentMax = await prisma.applicationQueueItem.aggregate({
    where: { user_id: args.user.id },
    _max: { position: true },
  });
  const results: Array<{ jobId: string; status: string; reasons: string[] }> = [];
  let position = (currentMax._max.position ?? 0) + 1;

  for (const job of jobs) {
    const assessment = await prisma.jobAssessment.findFirst({
      where: {
        user_id: args.user.id,
        job_id: job.id,
        decision: { not: 'INVALIDATED' },
        ...(args.discoveryRunId ? { autopilot_run_id: args.discoveryRunId } : {}),
      },
      orderBy: { created_at: 'desc' },
    });
    const eligibility = await evaluateLocalEligibility(args.user, job, assessment);
    const scorePass = Boolean(assessment && assessment.score >= 0.85 && assessment.decision === 'SHORTLISTED');
    const status = eligibility.status === 'PASS' && (scorePass || args.manual === true)
      ? 'QUEUED'
      : eligibility.status === 'FAIL' ? 'FAILED' : 'NEEDS_REVIEW';
    const readiness = {
      eligibility: eligibility.status,
      reasons: eligibility.reasons,
      factRefs: eligibility.factRefs,
      jobContentHash: eligibility.jobContentHash,
      scorePass,
      manualScoreOverride: args.manual === true && !scorePass,
      assessedAt: assessment?.created_at.toISOString() ?? null,
    };
    await prisma.applicationQueueItem.upsert({
      where: { user_id_job_id: { user_id: args.user.id, job_id: job.id } },
      update: {
        discovery_run_id: args.discoveryRunId ?? undefined,
        assessment_id: assessment?.id ?? null,
        status,
        readiness: readiness as Prisma.InputJsonValue,
      },
      create: {
        user_id: args.user.id,
        job_id: job.id,
        discovery_run_id: args.discoveryRunId ?? null,
        assessment_id: assessment?.id ?? null,
        position,
        status,
        readiness: readiness as Prisma.InputJsonValue,
      },
    });
    position += 1;
    results.push({ jobId: job.id, status, reasons: eligibility.reasons });
  }
  return results;
}

export async function removeApplicationQueueItem(userId: string, itemId: string) {
  return prisma.applicationQueueItem.deleteMany({
    where: { id: itemId, user_id: userId, status: { in: ['QUEUED', 'NEEDS_REVIEW', 'FAILED', 'CANCELLED'] } },
  });
}
