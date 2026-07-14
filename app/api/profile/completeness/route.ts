import { NextResponse } from 'next/server';
import { withUser } from '@/lib/with-tenant';
import { getProfile } from '@/lib/profile';
import { getProfileCompleteness } from '@/lib/profile-completeness';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET() {
  return withUser(async (user) => {
    const profile = await getProfile(user);
    const report = getProfileCompleteness(profile);
    return NextResponse.json({ success: true, report });
  });
}
