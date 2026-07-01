import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { runAsOperator, setOperator } from '@/lib/tenant';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 120;

const TENANT_MODELS = [
  'apiKey',
  'job',
  'application',
  'agentRun',
  'aiLog',
  'jobEvent',
  'waitpoint',
  'submissionIntent',
  'applyRun',
  'applyTask',
  'runCost',
  'deadLetter',
  'sourceRun',
  'profileNode',
] as const;

async function counts(userId: string) {
  const entries = await Promise.all(
    TENANT_MODELS.map(async (model) => {
      const delegate = prisma[model] as unknown as { count: (args: { where: { user_id: string } }) => Promise<number> };
      return [model, await delegate.count({ where: { user_id: userId } })] as const;
    }),
  );
  return Object.fromEntries(entries);
}

function profilePatch(source: {
  name: string;
  cv_text: string;
  cv_filename: string | null;
  cv_mime: string | null;
  cv_file: string | null;
  preferences_json: string | null;
  default_provider: string | null;
  default_model: string | null;
  premium_model: string | null;
}, target: {
  name: string;
  cv_text: string;
  cv_filename: string | null;
  cv_mime: string | null;
  cv_file: string | null;
  preferences_json: string | null;
  default_provider: string | null;
  default_model: string | null;
  premium_model: string | null;
}) {
  return {
    name: target.name.trim() ? target.name : source.name,
    cv_text: target.cv_text.trim() ? target.cv_text : source.cv_text,
    cv_filename: target.cv_filename ?? source.cv_filename,
    cv_mime: target.cv_mime ?? source.cv_mime,
    cv_file: target.cv_file ?? source.cv_file,
    preferences_json: target.preferences_json ?? source.preferences_json,
    default_provider: target.default_provider ?? source.default_provider,
    default_model: target.default_model ?? source.default_model,
    premium_model: target.premium_model ?? source.premium_model,
  };
}

export async function POST(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;
  setOperator();

  let body: { sourceEmail?: string; targetEmail?: string; dryRun?: boolean };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }
  const sourceEmail = body.sourceEmail?.trim().toLowerCase();
  const targetEmail = body.targetEmail?.trim().toLowerCase();
  const dryRun = body.dryRun !== false;
  if (!sourceEmail || !targetEmail || sourceEmail === targetEmail) {
    return NextResponse.json({ success: false, error: 'sourceEmail and targetEmail are required and must differ' }, { status: 400 });
  }

  return runAsOperator(async () => {
    const [source, target] = await Promise.all([
      prisma.user.findUnique({
        where: { email: sourceEmail },
        select: {
          id: true, email: true, name: true, cv_text: true, cv_filename: true, cv_mime: true, cv_file: true,
          preferences_json: true, default_provider: true, default_model: true, premium_model: true,
        },
      }),
      prisma.user.findUnique({
        where: { email: targetEmail },
        select: {
          id: true, email: true, name: true, cv_text: true, cv_filename: true, cv_mime: true, cv_file: true,
          preferences_json: true, default_provider: true, default_model: true, premium_model: true,
        },
      }),
    ]);
    if (!source || !target) {
      return NextResponse.json({ success: false, error: 'Source or target user not found' }, { status: 404 });
    }

    const before = { source: await counts(source.id), target: await counts(target.id) };
    const sourceJobs = await prisma.job.findMany({ where: { user_id: source.id }, select: { id: true, url: true } });
    const targetUrls = new Set((await prisma.job.findMany({ where: { user_id: target.id }, select: { url: true } })).map((j) => j.url));
    const conflicts = sourceJobs.filter((job) => targetUrls.has(job.url));

    if (dryRun || conflicts.length > 0) {
      return NextResponse.json({
        success: true,
        dryRun: true,
        blocked: conflicts.length > 0,
        reason: conflicts.length > 0 ? 'url_conflicts_prevent_safe_merge' : null,
        source,
        target,
        before,
        conflicts: conflicts.slice(0, 20),
      });
    }

    await prisma.$transaction(async (tx) => {
      await tx.apiKey.updateMany({ where: { user_id: source.id }, data: { user_id: target.id } });
      await tx.job.updateMany({ where: { user_id: source.id }, data: { user_id: target.id } });
      await tx.application.updateMany({ where: { user_id: source.id }, data: { user_id: target.id } });
      await tx.agentRun.updateMany({ where: { user_id: source.id }, data: { user_id: target.id } });
      await tx.aiLog.updateMany({ where: { user_id: source.id }, data: { user_id: target.id } });
      await tx.jobEvent.updateMany({ where: { user_id: source.id }, data: { user_id: target.id } });
      await tx.waitpoint.updateMany({ where: { user_id: source.id }, data: { user_id: target.id } });
      await tx.submissionIntent.updateMany({ where: { user_id: source.id }, data: { user_id: target.id } });
      await tx.applyRun.updateMany({ where: { user_id: source.id }, data: { user_id: target.id } });
      await tx.applyTask.updateMany({ where: { user_id: source.id }, data: { user_id: target.id } });
      await tx.runCost.updateMany({ where: { user_id: source.id }, data: { user_id: target.id } });
      await tx.deadLetter.updateMany({ where: { user_id: source.id }, data: { user_id: target.id } });
      await tx.sourceRun.updateMany({ where: { user_id: source.id }, data: { user_id: target.id } });
      await tx.profileNode.updateMany({ where: { user_id: source.id }, data: { user_id: target.id } });
      await tx.user.update({
        where: { id: target.id },
        data: profilePatch(source, target),
      });
    }, { timeout: 60_000 });

    const after = { source: await counts(source.id), target: await counts(target.id) };
    return NextResponse.json({ success: true, dryRun: false, source, target, before, after });
  });
}
