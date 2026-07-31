/**
 * GET /api/v1/onboarding/progress
 *   Get current onboarding progress
 *
 * PUT /api/v1/onboarding/progress
 *   Autosave onboarding step data
 *   Body: { step: string, data: Record<string, unknown> }
 */
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { withUser } from '@/lib/with-tenant';
import {
  getOnboardingProgress,
  autosaveOnboardingStep,
  ONBOARDING_STEPS,
  OnboardingRevisionConflict,
} from '@/lib/onboarding-v2';

const saveSchema = z.object({
  step: z.enum(ONBOARDING_STEPS.map((s) => s.id) as [string, ...string[]]),
  data: z.record(z.string(), z.unknown()),
  expectedRevision: z.number().int().min(0),
  completed: z.boolean().optional(),
});

export async function GET() {
  try {
    return withUser(async (user) => {
      const progress = await getOnboardingProgress(user);
      return NextResponse.json({
        ...progress,
        steps: ONBOARDING_STEPS.map((step) => ({
          ...step,
          completed: progress.completedSteps.includes(step.id),
          current: progress.currentStep === step.id,
        })),
      });
    });
  } catch (error) {
    return NextResponse.json(
      { error: (error as Error).message },
      { status: 500 },
    );
  }
}

export async function PUT(request: Request) {
  try {
    const body = saveSchema.parse(await request.json());
    return withUser(async (user) => {
      const revision = await autosaveOnboardingStep(
        user.id,
        body.step as 'identity' | 'cv_import' | 'fact_review' | 'contact' | 'experience' | 'job_strategy' | 'voice' | 'integrations' | 'budget',
        body.data,
        body.expectedRevision,
        body.completed ?? false,
      );
      return NextResponse.json({ success: true, step: body.step, revision });
    });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return NextResponse.json(
        { error: 'Invalid request', details: error.issues },
        { status: 400 },
      );
    }
    if (error instanceof OnboardingRevisionConflict) {
      return NextResponse.json({ error: 'REVISION_CONFLICT', currentRevision: error.currentRevision }, { status: 409 });
    }
    return NextResponse.json(
      { error: (error as Error).message },
      { status: 500 },
    );
  }
}
