export type RunRow = {
  id: string;
  run_type: 'DISCOVERY' | 'APPLICATION' | 'LEGACY';
  status: string;
  goal: string;
  deadline_at: string | null;
  strategy_json: unknown;
  spent_usd: number;
  budget_usd: number;
  created_at: string;
  updated_at: string;
};

export type RunJob = {
  id: string;
  title: string;
  company: string;
  location: string | null;
  score: number | null;
  status: string;
  source: string | null;
  url: string;
  apply_target: string | null;
};

export type RunDetail = RunRow & {
  counts: { evaluation: Record<string, number>; apply: Record<string, number> };
  evaluationTasks: Array<{
    id: string;
    job_id: string;
    kind: string;
    status: string;
    phase: string | null;
    result: unknown;
    last_error: string | null;
    job: RunJob | null;
  }>;
  assessments: Array<{
    id: string;
    job_id: string;
    assessment: unknown;
    score: number;
    quality_score: number;
    confidence: number;
    legitimacy_risk: string;
    decision: string;
    profile_snapshot_id: string;
  }>;
  shortlistEntries: Array<{ id: string; job_id: string; assessment_id: string; status: string }>;
  profileSnapshots: Array<{ id: string; version: number; snapshot_hash: string; status: string }>;
  applyRuns: Array<{
    id: string;
    status: string;
    tasks: Array<{
      id: string;
      job_id: string;
      status: string;
      phase: string | null;
      provider: string | null;
      attempt_count: number;
      last_error: string | null;
      job: RunJob | null;
    }>;
  }>;
};

export type AutomationSession = {
  id: string;
  mode: 'FETCH' | 'APPLY';
  status: string;
  duration_minutes: number;
  deadline_at: string;
  daily_verified_limit: number;
  budget_usd: number;
  vision_budget_usd: number;
  spent_usd: number;
  created_at: string;
  runs: RunRow[];
};

export type QueueItem = {
  id: string;
  job_id: string;
  discovery_run_id: string | null;
  assessment_id: string | null;
  application_run_id: string | null;
  position: number;
  status: string;
  readiness: unknown;
  added_at: string;
  job: RunJob | null;
  assessment: RunDetail['assessments'][number] | null;
};

export function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { cache: 'no-store', ...init });
  const body = await response.json().catch(() => ({})) as Record<string, unknown>;
  if (!response.ok || body.success === false) throw new Error(typeof body.error === 'string' ? body.error : `HTTP_${response.status}`);
  return body as T;
}

export function commandHeaders(): HeadersInit {
  return { 'Content-Type': 'application/json', 'Idempotency-Key': `ui-${crypto.randomUUID()}` };
}

export function friendlyError(error: unknown): string {
  const code = error instanceof Error ? error.message : String(error);
  return ({
    AUTONOMY_DISABLED: 'Aktivera ett granskat Autopilot-läge under Inställningar innan du startar ett pass.',
    AUTONOMY_PAUSED: 'Autopilot-policyn är pausad. Dina data är kvar och inget arbete startas.',
    GLOBAL_PAUSE_ACTIVE: 'Den globala säkerhetspausen är aktiv. Inget Fetch- eller Apply-pass kan starta.',
    AUTOMATION_SESSION_ALREADY_ACTIVE: 'Ett annat pass är redan aktivt. Pausa eller avsluta det först.',
    APPLICATION_QUEUE_EMPTY: 'Ansökningskön saknar jobb som är redo att behandlas.',
    VERIFIED_CANDIDATE_FACTS_REQUIRED: 'Onboardingen behöver minst en verifierad profiluppgift innan Nexus kan bedöma jobb.',
  } as Record<string, string>)[code] ?? code;
}
