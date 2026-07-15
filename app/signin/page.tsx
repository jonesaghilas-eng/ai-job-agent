'use client';

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';

/**
 * Sign-in page. The desktop app is single-user with no cloud auth — this page
 * simply redirects to the applications dashboard.
 */
export default function SignInPage() {
  const router = useRouter();
  useEffect(() => {
    router.replace('/applications');
  }, [router]);
  return null;
}
