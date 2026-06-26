/**
 * The curated onboarding intake fields — pure data, no server imports, so both
 * the client page and the server `onboarding.ts` can share one definition.
 */

export interface IntakeField {
  id: string;
  label: string;
  help: string;
  multiline?: boolean;
  required?: boolean;
}

/** The curated intake. Order is the on-screen order. */
export const INTAKE_FIELDS: IntakeField[] = [
  {
    id: 'current_role',
    label: 'Vad jobbar du med idag?',
    help: 'Din nuvarande (eller senaste) roll. Skriv "studerar" eller "söker mitt första jobb" om det passar bättre.',
    required: true,
  },
  {
    id: 'desired_roles',
    label: 'Vilket eller vilka yrken vill du jobba med?',
    help: 'Det här styr vilka jobb AI:n söker. Skriv en eller flera roller, t.ex. "Account Manager, Innesäljare, Kundansvarig".',
    required: true,
  },
  {
    id: 'seniority',
    label: 'Hur mycket erfarenhet har du inom det du söker?',
    help: 'T.ex. "3 år som säljare", "nyexaminerad", "10+ år med ledarroller".',
  },
  {
    id: 'strengths',
    label: 'Vad är du bäst på?',
    help: 'Dina starkaste färdigheter och styrkor — det AI:n ska lyfta fram. Var gärna konkret.',
    multiline: true,
    required: true,
  },
  {
    id: 'achievements',
    label: 'Dina viktigaste resultat och meriter',
    help: 'Gärna med siffror ("ökade försäljningen 30%"). AI:n använder dessa i personliga brev.',
    multiline: true,
  },
  {
    id: 'location',
    label: 'Var vill du jobba?',
    help: 'Ort(er) + distans/hybrid/på plats. T.ex. "Stockholm eller distans".',
  },
  {
    id: 'work_authorization',
    label: 'Har du rätt att arbeta i Sverige?',
    help: 'T.ex. "svensk medborgare", "permanent uppehållstillstånd", "behöver sponsring".',
  },
  {
    id: 'salary',
    label: 'Löneförväntning (valfritt)',
    help: 'T.ex. "35 000 kr/mån", eller lämna tomt.',
  },
  {
    id: 'dealbreakers',
    label: 'Vad vill du undvika?',
    help: 'Dealbreakers — t.ex. branscher, skiftarbete, långa restider, vissa företag.',
    multiline: true,
  },
  {
    id: 'must_not_claim',
    label: 'Något AI:n INTE får påstå om dig?',
    help: 'Skydd mot överdrifter, t.ex. "påstå inte att jag kan programmera" eller "jag har inte chefserfarenhet".',
    multiline: true,
  },
  {
    id: 'languages',
    label: 'Vilka språk talar du (och nivå)?',
    help: 'T.ex. "Svenska (modersmål), Engelska (flytande)".',
  },
  {
    id: 'elaboration',
    label: 'Övrigt du vill att AI:n ska veta',
    help: 'Fritt — motivation, mål, din situation, allt som hjälper AI:n förstå dig bättre.',
    multiline: true,
  },
];
