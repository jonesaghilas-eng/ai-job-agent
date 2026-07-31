import { createHash, createHmac } from 'node:crypto';
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { encryptSecret } from '@/lib/crypto';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { runAsOperator } from '@/lib/tenant';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const schema = z.object({
  jobKey: z.string().min(1).max(160),
  taskId: z.string().min(1).max(160),
  workerId: z.string().min(1).max(200),
  attempt: z.number().int().positive(),
  cancelEpoch: z.number().int().nonnegative(),
  browserLeaseId: z.string().min(1).max(160),
  browserFenceToken: z.string().min(1).max(256),
  browserLeaseGeneration: z.number().int().positive(),
  fields: z.array(z.object({
    name: z.string().min(1).max(500),
    label: z.string().min(1).max(500),
    value: z.string().max(10_000),
    sourceKind: z.string().max(80).optional(),
    sourceId: z.string().max(200).optional(),
    canonicalKey: z.string().max(300).optional(),
  })).min(1).max(100),
});

function sensitivity(field: z.infer<typeof schema>['fields'][number]): 'CREDENTIAL' | 'TRANSIENT' | 'SENSITIVE' | 'NORMAL' {
  const haystack = `${field.label} ${field.name} ${field.canonicalKey ?? ''}`.toLowerCase();
  if (field.sourceKind === 'HOST_CREDENTIAL' || /password|lösenord/.test(haystack)) return 'CREDENTIAL';
  if (field.sourceKind === 'TASK_TRANSIENT' || /otp|one.?time|verification code|verifieringskod|magic.?link/.test(haystack)) return 'TRANSIENT';
  if (/personnummer|social security|national id|födelsedatum|date of birth|demograf|ethnicity|disability|funktionsnedsättning|gender|kön/.test(haystack)) return 'SENSITIVE';
  return 'NORMAL';
}

export async function POST(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;
  const parsed = schema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ success: false, error: 'INVALID_FIELD_AUDIT' }, { status: 400 });
  const body = parsed.data;

  return runAsOperator(async () => {
    const now = new Date();
    const [task, browserLease] = await Promise.all([
      prisma.applyTask.findFirst({
        where: {
          id: body.taskId,
          job_id: body.jobKey,
          worker_id: body.workerId,
          attempt_count: body.attempt,
          cancel_epoch: body.cancelEpoch,
          status: 'BROWSER_RUNNING',
          lease_until: { gt: now },
        },
      }),
      prisma.browserLease.findFirst({
        where: {
          id: body.browserLeaseId,
          owner_task_id: body.taskId,
          fence_token: body.browserFenceToken,
          generation: body.browserLeaseGeneration,
          status: 'ACTIVE',
          lease_until: { gt: now },
        },
      }),
    ]);
    if (!task || !browserLease || task.user_id !== browserLease.user_id) {
      return NextResponse.json({ success: false, error: 'STALE_FIELD_AUDIT_FENCE' }, { status: 409 });
    }

    const hmacKey = process.env.APP_ENCRYPTION_KEY || process.env.WORKER_SECRET;
    if (!hmacKey) return NextResponse.json({ success: false, error: 'AUDIT_HASH_KEY_MISSING' }, { status: 503 });
    const attemptKey = `${task.id}:${body.attempt}`;
    await prisma.$transaction(body.fields.map((field) => {
      const kind = sensitivity(field);
      const fieldFingerprint = createHash('sha256').update(`${field.name}\u0000${field.label}`).digest('hex');
      const answerHash = createHmac('sha256', hmacKey).update(field.value).digest('hex');
      const factRevisionId = field.sourceKind === 'VERIFIED_FACT' ? field.sourceId : null;
      const answerRevisionId = field.sourceKind === 'VERIFIED_ANSWER' ? field.sourceId : null;
      const neverPersistValue = kind === 'CREDENTIAL' || kind === 'TRANSIENT';
      return prisma.applicationFieldAudit.upsert({
        where: {
          user_id_apply_task_id_attempt_key_field_fingerprint: {
            user_id: task.user_id,
            apply_task_id: task.id,
            attempt_key: attemptKey,
            field_fingerprint: fieldFingerprint,
          },
        },
        create: {
          user_id: task.user_id,
          job_id: task.job_id,
          apply_task_id: task.id,
          attempt_key: attemptKey,
          field_fingerprint: fieldFingerprint,
          field_label: field.label,
          display_value: kind === 'NORMAL' ? field.value : neverPersistValue ? '[LOKALT IFYLLT · EJ LAGRAT]' : '[SKYDDAT VÄRDE]',
          encrypted_value: kind === 'SENSITIVE' ? encryptSecret(field.value) : null,
          answer_hash: answerHash,
          fact_revision_id: factRevisionId,
          answer_revision_id: answerRevisionId,
          sensitivity: kind,
          action: 'FILLED_BY_HOST',
          worker_id: body.workerId,
          fence_generation: body.browserLeaseGeneration,
        },
        update: {},
      });
    }));
    return NextResponse.json({ success: true, recorded: body.fields.length });
  });
}
