import { redirect } from 'next/navigation';
import { getCurrentUserOrNull } from '@/lib/auth';
import { getOnboardingProgress, isOnboarded } from '@/lib/onboarding-v2';

export default async function HomePage() {
  const user = await getCurrentUserOrNull();
  if (!user) redirect('/signin');
  const progress = await getOnboardingProgress(user);
  redirect(isOnboarded(progress) ? '/autopilot/fetch' : '/onboarding');
}
