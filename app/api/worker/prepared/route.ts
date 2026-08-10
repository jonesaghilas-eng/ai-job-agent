import { NextResponse } from 'next/server';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { withJobOwner } from '@/lib/worker-scope';
import { openWaitpoint, WaitpointKind, type WaitpointKind as WaitpointKindValue } from '@/lib/waitpoint';
import { recordEvent, JobEventType } from '@/lib/events';
import { prisma } from '@/lib/db';
import { DATA_LIMITS } from '@/lib/data-limits';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function hasConcreteHumanAction(body: {
  kind?: WaitpointKindValue;
  missing?: { label: string; name?: string; reason: string; required?: boolean }[];
  liveViewUrl?: string | null;
  summary?: string;
}) {
  if (body.kind === WaitpointKind.SOLVE_CAPTCHA) return Boolean(body.liveViewUrl) || Boolean(body.summary);
  if (body.kind === WaitpointKind.CONFIRM_SUBMIT) return true;
  if (body.kind !== WaitpointKind.ANSWER_QUESTION) return true;
  const missing = body.missing ?? [];
  const concreteMissing = missing.filter((m) => {
    const text = `${m.label ?? ''} ${m.name ?? ''} ${m.reason ?? ''}`.trim();
    return text.length > 0 && !/^login\/konto\s+auth_automation_needs_human$/i.test(text);
  });
  return concreteMissing.length > 0 || Boolean(body.liveViewUrl);
}

/**
 * The worker has filled the form and is parked on it. Open a CONFIRM_SUBMIT
 * waitpoint (which notifies the human) — the §A.2 hard boundary means nothing is
 * submitted until the human resolves this. 24h expiry.
 */
export async function POST(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;

  const contentLength = Number(req.headers.get('content-length') ?? 0);
  if (Number.isFinite(contentLength) && contentLength > DATA_LIMITS.waitpointPromptBytes * 2) {
    return NextResponse.json({ success: false, error: 'Waitpoint payload is too large' }, { status: 413 });
  }

  let body: {
    jobKey?: string;
    applyTaskId?: string | null;
    attemptCount?: number | null;
    applyUrl?: string;
    summary?: string;
    filled?: { label: string; value: string }[];
    missing?: { label: string; name?: string; reason: string; required?: boolean }[];
    provider?: string | null;
    liveViewUrl?: string | null;
    browserSessionId?: string | null;
    stageReport?: {
      step: number;
      url: string;
      provider: string;
      pageKind: string;
      fields: number;
      uploads: number;
      missing: number;
    }[];
    kind?: WaitpointKindValue;
  };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }
  if (!body.jobKey) {
    return NextResponse.json({ success: false, error: 'Missing jobKey' }, { status: 400 });
  }
  if ((body.filled?.length ?? 0) > DATA_LIMITS.waitpointFilledItems
    || (body.missing?.length ?? 0) > DATA_LIMITS.waitpointMissingItems
    || (body.stageReport?.length ?? 0) > DATA_LIMITS.waitpointStageItems) {
    return NextResponse.json({ success: false, error: 'Waitpoint item limit exceeded' }, { status: 413 });
  }
  const kind = body.kind && Object.values(WaitpointKind).includes(body.kind) ? body.kind : WaitpointKind.CONFIRM_SUBMIT;
  if (
    kind !== WaitpointKind.CONFIRM_SUBMIT &&
    (!body.applyTaskId || !Number.isInteger(body.attemptCount) || (body.attemptCount ?? 0) < 1)
  ) {
    return NextResponse.json({
      success: false,
      error: 'Human waitpoints require an active task/attempt binding',
    }, { status: 400 });
  }

  let activeTask: { id: string; cancel_epoch: number } | null = null;
  if (body.applyTaskId) {
    const foundTask = await withJobOwner(body.jobKey, () =>
      // Tenant scoping is injected by withJobOwner.
      prisma.applyTask.findFirst({
        where: {
          id: body.applyTaskId!,
          job_id: body.jobKey!,
          attempt_count: body.attemptCount ?? -1,
          status: 'BROWSER_RUNNING',
          lease_until: { gt: new Date() },
          worker_id: { not: null },
        },
        select: { id: true, cancel_epoch: true },
      }),
    );
    if (!foundTask) {
      return NextResponse.json({
        success: false,
        error: 'Task/attempt binding is stale or not actively leased',
      }, { status: 409 });
    }
    // Preserve a server-derived cancellation epoch in the waitpoint binding.
    // A caller cannot choose or downgrade this value.
    activeTask = foundTask;
  }
  if (!hasConcreteHumanAction({ ...body, kind })) {
    await withJobOwner(body.jobKey, async () => {
      await recordEvent({
        jobKey: body.jobKey!,
        type: JobEventType.WORKER_STEP,
        payload: {
          step: 'Tom blocker avvisad',
          detail: 'Workern försökte skapa en blocker utan konkret fråga. Den visas inte för användaren; jobbet ska återköas/repareras.',
          data: { provider: body.provider ?? null, summary: body.summary ?? null },
        },
        source: 'worker',
      });
    });
    return NextResponse.json({
      success: true,
      waitpointId: null,
      ignored: true,
      reason: 'empty_human_action',
    });
  }

  // Scope the waitpoint to the job's owner so it isn't orphaned (user_id='').
  const wp = await withJobOwner(body.jobKey, () =>
    openWaitpoint({
      jobKey: body.jobKey!,
      kind,
      prompt: {
        summary: (body.summary ?? 'An application is filled and ready to submit. Review and confirm.').slice(0, 4_000),
        taskId: body.applyTaskId ?? null,
        attemptCount: body.attemptCount ?? null,
        attemptKey: body.applyTaskId && body.attemptCount && activeTask
          ? `${body.applyTaskId}:${body.attemptCount}:${activeTask.cancel_epoch}`
          : null,
        cancelEpoch: activeTask?.cancel_epoch ?? null,
        // answerWaitpoint intentionally resets the retry counter after human
        // input; the resumed lease is therefore logical attempt 1.
        resumeAttemptCount: body.applyTaskId ? 1 : null,
        resumeAttemptKey: body.applyTaskId ? `${body.applyTaskId}:1` : null,
        applyUrl: body.applyUrl?.slice(0, 2_048) ?? null,
        filled: (body.filled ?? []).map((field) => ({
          label: String(field.label ?? '').slice(0, 500),
          value: String(field.value ?? '').slice(0, DATA_LIMITS.waitpointAnswerChars),
        })),
        missing: (body.missing ?? []).map((field) => ({
          label: String(field.label ?? '').slice(0, 500),
          name: field.name?.slice(0, 500),
          reason: String(field.reason ?? '').slice(0, 1_000),
          required: field.required === true,
        })),
        provider: body.provider?.slice(0, 200) ?? null,
        liveViewUrl: body.liveViewUrl?.slice(0, 2_048) ?? null,
        browserSessionId: body.browserSessionId?.slice(0, 500) ?? null,
        stageReport: (body.stageReport ?? []).map((stage) => ({
          step: Number.isFinite(stage.step) ? stage.step : 0,
          url: String(stage.url ?? '').slice(0, 2_048),
          provider: String(stage.provider ?? '').slice(0, 200),
          pageKind: String(stage.pageKind ?? '').slice(0, 200),
          fields: Number.isFinite(stage.fields) ? stage.fields : 0,
          uploads: Number.isFinite(stage.uploads) ? stage.uploads : 0,
          missing: Number.isFinite(stage.missing) ? stage.missing : 0,
        })),
      },
      expiresInMs:
        kind === WaitpointKind.ANSWER_QUESTION &&
        (body.missing ?? []).some((field) =>
          /otp|one.?time|2fa|mfa|verification|verifiering|magic.?link|\bkod\b|\bcode\b/i
            .test(`${field.label} ${field.reason}`),
        )
          ? 10 * 60 * 1000
          : 24 * 60 * 60 * 1000,
    }),
  );
  if (wp === null) return NextResponse.json({ success: false, error: 'Unknown jobKey' }, { status: 404 });

  return NextResponse.json({ success: true, waitpointId: wp.id });
}
