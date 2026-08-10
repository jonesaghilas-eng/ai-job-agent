import { NextResponse } from 'next/server';
import { answerWaitpoint } from '@/lib/apply/answer-waitpoint';
import { withUser } from '@/lib/with-tenant';
import { DATA_LIMITS } from '@/lib/data-limits';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Resolve only the exact task/attempt-bound ANSWER_QUESTION waitpoint.
 *
 * The shared service performs the security-critical transaction: transient
 * values are encrypted, reusable answers become verified CandidateAnswers,
 * the waitpoint is consumed once, and only its fenced parked task is requeued.
 * Keeping the route as a thin adapter prevents web and Telegram answers from
 * drifting into different authorization or persistence rules.
 */
export async function POST(req: Request) {
  const contentLength = Number(req.headers.get('content-length') ?? 0);
  if (Number.isFinite(contentLength) && contentLength > DATA_LIMITS.waitpointPromptBytes * 2) {
    return NextResponse.json({ success: false, error: 'Answer payload is too large' }, { status: 413 });
  }
  let body: {
    id?: string;
    answers?: Array<{ label?: string; value?: string; transient?: boolean }>;
  };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }
  if (!body.id || !Array.isArray(body.answers)) {
    return NextResponse.json(
      { success: false, error: 'Missing waitpoint id or answers' },
      { status: 400 },
    );
  }

  try {
    return await withUser(async (user) => {
      const result = await answerWaitpoint(
        user.id,
        body.id!,
        body.answers!.map((answer) => ({
          label: answer.label ?? '',
          value: answer.value ?? '',
          transient: answer.transient,
        })),
      );
      if (!result.ok) {
        const status =
          result.error === 'waitpoint not found' ? 404 :
          ['no answers', 'too many answers'].includes(result.error ?? '') ? 400 :
          409;
        return NextResponse.json(
          { success: false, error: result.error },
          { status },
        );
      }
      return NextResponse.json({
        success: true,
        saved: result.saved,
        requeued: result.requeued,
        jobKey: result.jobKey,
      });
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'answer failed';
    return NextResponse.json(
      { success: false, error: message },
      { status: message === 'UNAUTHENTICATED' ? 401 : 500 },
    );
  }
}
