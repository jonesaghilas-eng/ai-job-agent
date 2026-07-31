import { Prisma, type User } from '@prisma/client';
import { prisma } from './db';
import { getProfileReadiness } from './readiness';
import { runWithTenant } from './tenant';

export const ONBOARDING_STEPS = [
  { id: 'identity', label: 'Identitet', description: 'Google-inloggning och separat profil' },
  { id: 'cv_import', label: 'CV-import', description: 'Originalfil och lokal textextraktion' },
  { id: 'fact_review', label: 'Faktagranskning', description: 'Bekräfta vad Nexus får säga om dig' },
  { id: 'contact', label: 'Kontakt', description: 'Kontakt, ort och praktiska förutsättningar' },
  { id: 'experience', label: 'Erfarenhet', description: 'Erfarenhet, utbildning och kompetenser' },
  { id: 'job_strategy', label: 'Jobbstrategi', description: 'Målroller samt bra och dåliga jobb' },
  { id: 'voice', label: 'Ton & kvalitet', description: 'Dokumentstil och förbjudna påståenden' },
  { id: 'integrations', label: 'Integrationer', description: 'Gmail och Telegram — valfria, profilspecifika kanaler' },
  { id: 'budget', label: 'Budget & rättigheter', description: 'Kostnadstak och separata autonomirättigheter' },
] as const;

export type OnboardingStepId = (typeof ONBOARDING_STEPS)[number]['id'];

export interface OnboardingProgress {
  currentStep: OnboardingStepId;
  completedSteps: OnboardingStepId[];
  progressPercent: number;
  savedData: Record<string, { revision: number; completed: boolean; value: unknown }>;
  capabilities: Awaited<ReturnType<typeof getProfileReadiness>>['capabilities'];
  blockers: string[];
}

export async function getOnboardingProgress(user: User): Promise<OnboardingProgress> {
  // Server components call this after resolving the session, outside the
  // route helper that normally establishes AsyncLocalStorage. Scope it here
  // as well: ProfileSectionState is tenant-owned and must never rely on a
  // process-global or best-effort session context.
  return runWithTenant(user.id, async () => {
    const [readiness, states] = await Promise.all([
      getProfileReadiness(user),
      prisma.profileSectionState.findMany({ where: { user_id: user.id } }),
    ]);
    const stateBySection = new Map(states.map((state) => [state.section, state]));
    const completed = new Set<OnboardingStepId>();
    if (readiness.details.identity.ok) completed.add('identity');
    if (readiness.details.documentProfile.ok) completed.add('cv_import');
    if (readiness.details.verifiedFacts.ok) completed.add('fact_review');
    if (readiness.details.verifiedFacts.ok && stateBySection.get('contact')?.completed) completed.add('contact');
    if (readiness.details.experienceAndSkills.ok) completed.add('experience');
    if (readiness.details.jobStrategy.ok) completed.add('job_strategy');
    if (stateBySection.get('voice')?.completed) completed.add('voice');
    // Integrations improve the corresponding capability (Gmail for verified
    // email, Telegram for autonomous gap handling) but must not trap a user in
    // onboarding or block Fetch/prepare-only when they deliberately defer
    // them. The saved step records that choice per tenant.
    if (stateBySection.get('integrations')?.completed) completed.add('integrations');
    if (readiness.details.policyAndConsents.ok) completed.add('budget');

    const completedSteps = ONBOARDING_STEPS
      .map((step) => step.id)
      .filter((step) => completed.has(step));
    const currentStep = ONBOARDING_STEPS.find((step) => !completed.has(step.id))?.id ?? 'budget';
    return {
      currentStep,
      completedSteps,
      progressPercent: Math.max(
        readiness.profileProgress,
        Math.round((completedSteps.length / ONBOARDING_STEPS.length) * 100),
      ),
      savedData: Object.fromEntries(states.map((state) => [state.section, {
        revision: state.revision,
        completed: state.completed,
        value: state.data,
      }])),
      capabilities: readiness.capabilities,
      blockers: readiness.blockers,
    };
  });
}

export function isOnboarded(progress: OnboardingProgress): boolean {
  return progress.completedSteps.length === ONBOARDING_STEPS.length;
}

export class OnboardingRevisionConflict extends Error {
  constructor(public readonly currentRevision: number) {
    super('ONBOARDING_REVISION_CONFLICT');
  }
}

export async function autosaveOnboardingStep(
  userId: string,
  step: OnboardingStepId,
  data: Record<string, unknown>,
  expectedRevision: number,
  completed = false,
): Promise<number> {
  return prisma.$transaction(async (db) => {
    const current = await db.profileSectionState.findUnique({
      where: { user_id_section: { user_id: userId, section: step } },
    });
    const currentRevision = current?.revision ?? 0;
    if (currentRevision !== expectedRevision) throw new OnboardingRevisionConflict(currentRevision);
    const revision = currentRevision + 1;
    await db.profileSectionState.upsert({
      where: { user_id_section: { user_id: userId, section: step } },
      create: {
        user_id: userId,
        section: step,
        revision,
        completed,
        data: data as Prisma.InputJsonValue,
      },
      update: {
        revision,
        completed,
        data: data as Prisma.InputJsonValue,
      },
    });
    return revision;
  });
}

export async function loadOnboardingStep(userId: string, step: OnboardingStepId) {
  const state = await prisma.profileSectionState.findUnique({
    where: { user_id_section: { user_id: userId, section: step } },
  });
  return state ? {
    revision: state.revision,
    completed: state.completed,
    value: state.data as Record<string, unknown>,
  } : null;
}
