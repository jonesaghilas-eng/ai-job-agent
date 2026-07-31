// Compatibility callback for existing Google Cloud beta configuration. Both
// URLs use the same PKCE/state/subject-checked implementation.
import { GET as googleCallback } from '@/app/api/v1/auth/google/callback/route';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  return googleCallback(request);
}
