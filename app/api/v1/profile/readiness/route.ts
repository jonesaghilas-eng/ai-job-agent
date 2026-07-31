/**
 * GET /api/v1/profile/readiness
 *
 * Returns profile readiness: completeness percentage, capability flags,
 * and detailed status per subsystem.
 */
import { NextResponse } from 'next/server';
import { withUser } from '@/lib/with-tenant';
import { getProfileReadiness } from '@/lib/readiness';

export async function GET() {
  try {
    return withUser(async (user) => NextResponse.json(await getProfileReadiness(user)));
  } catch (error) {
    return NextResponse.json(
      { error: (error as Error).message },
      { status: 500 },
    );
  }
}
