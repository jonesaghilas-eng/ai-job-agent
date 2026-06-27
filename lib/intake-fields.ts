/**
 * The curated onboarding intake — pure data, no server imports, shared by the
 * client wizard and the server `onboarding.ts`.
 *
 * This is intentionally thorough: the richer and more grounded the intake, the
 * better the AI can (1) search the right jobs, (2) score fit honestly, and
 * (3) write specific, truthful cover letters — without hallucinating. Each field
 * belongs to a wizard `step` (the on-screen grouping).
 */

export interface IntakeField {
  id: string;
  label: string;
  help: string;
  step: string;
  multiline?: boolean;
  required?: boolean;
}

/** Wizard steps in order (the CV step is separate, handled by the page). */
export const INTAKE_STEPS: { id: string; title: string; subtitle: string }[] = [
  { id: 'background', title: 'Din bakgrund', subtitle: 'Vad du gör idag och var du kommer ifrån.' },
  { id: 'direction', title: 'Mål & inriktning', subtitle: 'Vart du vill — det här styr vad AI:n söker.' },
  { id: 'strengths', title: 'Styrkor & meriter', subtitle: 'Det AI:n ska lyfta fram i varje ansökan.' },
  { id: 'practical', title: 'Praktiskt', subtitle: 'Var, hur och på vilka villkor du vill jobba.' },
  { id: 'voice', title: 'Ramar & röst', subtitle: 'Vad AI:n ska undvika, aldrig påstå, och hur den låter.' },
];

export const INTAKE_FIELDS: IntakeField[] = [
  // ── Background ──
  { id: 'current_role', step: 'background', required: true, label: 'Vad jobbar du med idag?', help: 'Din nuvarande (eller senaste) roll. Skriv "studerar" eller "söker mitt första jobb" om det passar.' },
  { id: 'seniority', step: 'background', label: 'Hur mycket erfarenhet har du?', help: 'T.ex. "3 år som säljare", "nyexaminerad", "10+ år med ledarroller".' },
  { id: 'industries_background', step: 'background', label: 'Vilka branscher har du jobbat i?', help: 'T.ex. "detaljhandel, bilförsäljning, mode".' },
  { id: 'education', step: 'background', label: 'Utbildning', help: 'Examen, skola, år — eller "gymnasium" / relevanta kurser & certifikat.', multiline: true },

  // ── Direction ──
  { id: 'desired_roles', step: 'direction', required: true, label: 'Vilket eller vilka yrken vill du jobba med?', help: 'Det här styr exakt vilka jobb AI:n söker. En eller flera roller, t.ex. "Account Manager, Innesäljare, Kundansvarig".' },
  { id: 'desired_level', step: 'direction', label: 'Vilken nivå siktar du på?', help: 'T.ex. "instegsjobb", "samma nivå som idag", "ett steg upp / teamledare".' },
  { id: 'industries_target', step: 'direction', label: 'Branscher du vill jobba i', help: 'Vart du helst vill — t.ex. "mode, tech, detaljhandel". Lämna tomt för alla.' },
  { id: 'career_motivation', step: 'direction', label: 'Vad är du ute efter? (motivation)', help: 'Vad du vill ha ut av nästa jobb — utveckling, miljö, mål. Hjälper AI:n förstå vad som passar dig.', multiline: true },

  // ── Strengths ──
  { id: 'strengths', step: 'strengths', required: true, label: 'Vad är du bäst på?', help: 'Dina starkaste färdigheter och styrkor — var konkret.', multiline: true },
  { id: 'achievements', step: 'strengths', label: 'Dina viktigaste resultat och meriter', help: 'Gärna med siffror ("ökade försäljningen 30%"). AI:n använder dessa i personliga brev.', multiline: true },
  { id: 'skills', step: 'strengths', label: 'Konkreta färdigheter & verktyg', help: 'T.ex. "kassasystem, CRM, Excel, kundbemötande, merförsäljning".' },
  { id: 'soft_skills', step: 'strengths', label: 'Personliga egenskaper', help: 'T.ex. "driven, social, noggrann, tävlingsinriktad".' },

  // ── Practical ──
  { id: 'location', step: 'practical', label: 'Var vill du jobba?', help: 'Ort(er). T.ex. "Malmö, Lund" eller "hela Sverige".' },
  { id: 'remote_pref', step: 'practical', label: 'På plats, hybrid eller distans?', help: 'T.ex. "på plats", "hybrid", "helst distans".' },
  { id: 'work_authorization', step: 'practical', label: 'Har du rätt att arbeta i Sverige?', help: 'T.ex. "svensk medborgare", "permanent uppehållstillstånd", "behöver sponsring".' },
  { id: 'salary', step: 'practical', label: 'Löneförväntning (valfritt)', help: 'T.ex. "32 000–37 000 kr/mån", eller lämna tomt.' },
  { id: 'availability', step: 'practical', label: 'När kan du börja?', help: 'T.ex. "omgående", "1 månads uppsägningstid".' },
  { id: 'languages', step: 'practical', label: 'Språk (och nivå)', help: 'T.ex. "Svenska (modersmål), Engelska (flytande)".' },

  // ── Voice & boundaries ──
  { id: 'dealbreakers', step: 'voice', label: 'Vad vill du undvika?', help: 'Dealbreakers — branscher, skiftarbete, restider, vissa företag.', multiline: true },
  { id: 'must_not_claim', step: 'voice', label: 'Något AI:n INTE får påstå om dig?', help: 'Skydd mot överdrifter, t.ex. "påstå inte att jag kan programmera" eller "jag har ingen chefserfarenhet".', multiline: true },
  { id: 'tone', step: 'voice', label: 'Ton i personliga brev', help: 'T.ex. "professionell och varm", "rakt på sak", "entusiastisk".' },
  { id: 'elaboration', step: 'voice', label: 'Övrigt AI:n ska veta', help: 'Fritt — situation, mål, allt som hjälper AI:n förstå dig bättre.', multiline: true },
];
