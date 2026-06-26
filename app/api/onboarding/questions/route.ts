import { NextResponse } from 'next/server';
import { getCurrentUser } from '@/lib/auth';
import { generateIntakeQuestions } from '@/lib/onboarding';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/** Generate the AI intake questions for the current user (grounded in their CV). */
export async function POST() {
  const user = await getCurrentUser();
  try {
    const result = await generateIntakeQuestions(user);
    return NextResponse.json({ success: true, ...result });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to generate questions';
    const status = message.includes('API key') ? 400 : 500;
    if (status === 500) console.error('Intake questions failed:', error);
    return NextResponse.json({ success: false, error: message }, { status });
  }
}
