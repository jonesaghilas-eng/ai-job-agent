import { NextResponse } from 'next/server';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { withJobOwner } from '@/lib/worker-scope';
import {
  completeSideEffectGrant,
  consumeSideEffectGrant,
  issueSideEffectGrant,
  type GenericSideEffectKind,
  type SideEffectBinding,
  type SideEffectTarget,
} from '@/lib/apply/side-effect-grants';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type RequestBody = {
  action?: 'issue' | 'consume' | 'complete';
  jobKey?: string;
  kind?: GenericSideEffectKind;
  grantId?: string;
  token?: string;
  succeeded?: boolean;
  taskId?: string;
  attempt?: number;
  workerId?: string;
  leaseToken?: string;
  browserFence?: string;
  browserLeaseGeneration?: number;
  cancelEpoch?: number;
  origin?: string;
  recipient?: string;
  termsUrl?: string;
  termsDocumentHash?: string;
};

const KINDS = new Set<GenericSideEffectKind>([
  'CV_UPLOAD',
  'PORTAL_ACCOUNT_CREATE',
  'TERMS_ACCEPT',
  'EMAIL_SEND',
]);

function stringField(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max;
}

function binding(body: RequestBody, userId: string): SideEffectBinding | null {
  if (!stringField(body.taskId, 160)
    || !Number.isSafeInteger(body.attempt)
    || Number(body.attempt) < 0
    || !stringField(body.workerId, 160)
    || !stringField(body.leaseToken, 512)
    || !stringField(body.browserFence, 256)
    || !Number.isSafeInteger(body.browserLeaseGeneration)
    || Number(body.browserLeaseGeneration) < 1
    || !Number.isSafeInteger(body.cancelEpoch)
    || Number(body.cancelEpoch) < 0
    || !stringField(body.origin, 2048)) {
    return null;
  }
  return {
    userId,
    taskId: body.taskId,
    attempt: Number(body.attempt),
    workerId: body.workerId,
    leaseToken: body.leaseToken,
    browserFence: body.browserFence,
    browserLeaseGeneration: Number(body.browserLeaseGeneration),
    cancelEpoch: Number(body.cancelEpoch),
    origin: body.origin,
  };
}

function target(body: RequestBody): SideEffectTarget | null {
  if (!body.kind || !KINDS.has(body.kind)) return null;
  if (body.kind === 'CV_UPLOAD') return { kind: body.kind };
  if (body.kind === 'PORTAL_ACCOUNT_CREATE') return { kind: body.kind };
  if (body.kind === 'TERMS_ACCEPT') {
    if (!stringField(body.termsUrl, 2048) || !/^[a-f0-9]{64}$/.test(body.termsDocumentHash ?? '')) return null;
    return {
      kind: body.kind,
      termsUrl: body.termsUrl,
      termsDocumentHash: body.termsDocumentHash!,
    };
  }
  if (!stringField(body.recipient, 320)) return null;
  return { kind: body.kind, recipient: body.recipient };
}

export async function POST(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;

  let body: RequestBody;
  try {
    const value: unknown = await req.json();
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid');
    body = value as RequestBody;
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }
  if (!stringField(body.jobKey, 160)) {
    return NextResponse.json({ success: false, error: 'Invalid jobKey' }, { status: 400 });
  }
  if (!['issue', 'consume', 'complete'].includes(body.action ?? '')) {
    return NextResponse.json({ success: false, error: 'Invalid action' }, { status: 400 });
  }
  if (body.action === 'complete') {
    if (!stringField(body.grantId, 160)
      || !stringField(body.token, 256)
      || typeof body.succeeded !== 'boolean') {
      return NextResponse.json({ success: false, error: 'Invalid side-effect completion' }, { status: 400 });
    }
  } else if (!target(body) || !binding(body, '__preflight__')
    || (body.action === 'consume' && (!stringField(body.grantId, 160) || !stringField(body.token, 256)))) {
    return NextResponse.json({ success: false, error: 'Invalid side-effect grant request' }, { status: 400 });
  }

  const result = await withJobOwner(body.jobKey, async (userId) => {
    if (body.action === 'complete') {
      if (!stringField(body.grantId, 160)
        || !stringField(body.token, 256)
        || typeof body.succeeded !== 'boolean') {
        return { invalid: true } as const;
      }
      const completed = await completeSideEffectGrant({
        userId,
        grantId: body.grantId,
        token: body.token,
        succeeded: body.succeeded,
      });
      return { success: true, ok: completed } as const;
    }

    const requestedTarget = target(body);
    const requestedBinding = binding(body, userId);
    if (!requestedTarget || !requestedBinding) return { invalid: true } as const;

    if (body.action === 'issue') {
      return issueSideEffectGrant(body.jobKey!, requestedBinding, requestedTarget);
    }
    if (!stringField(body.grantId, 160) || !stringField(body.token, 256)) {
      return { invalid: true } as const;
    }
    return consumeSideEffectGrant({
      jobKey: body.jobKey!,
      grantId: body.grantId,
      token: body.token,
      binding: requestedBinding,
      target: requestedTarget,
    });
  });

  if (result === null) {
    return NextResponse.json({ success: false, error: 'Unknown jobKey' }, { status: 404 });
  }
  if ('invalid' in result) {
    return NextResponse.json({ success: false, error: 'Invalid side-effect grant request' }, { status: 400 });
  }
  return NextResponse.json({ success: true, ...result }, { status: result.ok ? 200 : 409 });
}
