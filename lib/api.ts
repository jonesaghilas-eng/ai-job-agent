import { useInfiniteQuery, useQuery } from '@tanstack/react-query';

export type Application = { id: string; cover_letter: string; critique_json?: string | null; status: string };

export type Job = {
  id: string;
  title: string;
  company: string;
  description: string;
  url: string;
  location: string | null;
  score: number | null;
  status: string;
  submission_verification?: 'VERIFIED' | 'HISTORICAL_UNVERIFIED' | 'NONE';
  strategy_json: string | null;
  apply_method: string | null;
  apply_target: string | null;
  created_at: string;
  last_error?: string | null;
  latest_error?: {
    payload: unknown;
    occurred_at: string;
    source: string | null;
  };
  recent_events?: {
    type: string;
    payload: unknown;
    occurred_at: string;
    source: string | null;
  }[];
  applications: Application[];
};

export type Run = {
  id: string;
  status: string;
  started_at: string;
  ended_at: string | null;
  jobs_fetched: number;
  jobs_scored: number;
  jobs_ranked: number;
  instructions?: string | null;
  letter_model?: string | null;
};

export type ApplyTask = {
  id: string;
  apply_run_id: string;
  job_id: string;
  status: string;
  phase: string | null;
  provider: string | null;
  attempt_count: number;
  next_attempt_at: string | null;
  lease_until: string | null;
  live_view_url: string | null;
  stage_report: unknown;
  last_error: string | null;
  created_at: string;
  updated_at: string;
  job?: { id: string; title: string; company: string; status: string; apply_target?: string | null; url?: string | null } | null;
};

export type ApplyRun = {
  id: string;
  status: string;
  mode: string;
  speed_profile: string;
  total: number;
  submitted_count: number;
  unverified_count: number;
  blocked_count: number;
  failed_count: number;
  started_at: string;
  ended_at: string | null;
  updated_at: string;
  tasks: ApplyTask[];
};

export type WorkItem = {
  taskId: string;
  jobId: string;
  jobKey: string;
  title: string | null;
  company: string | null;
  jobStatus: string | null;
  status: string;
  phase: string | null;
  attempts: number;
  nextAttemptAt: string | null;
  updatedAt: string;
  lastError: string | null;
  report: string | null;
  answers: { q: string; a: string }[];
};

export type ApplyWorklist = {
  running: WorkItem[];
  waiting: WorkItem[];
  blocked: WorkItem[];
  finished: WorkItem[];
};

export type ApiKeyInfo = { id: string; provider: string; label: string | null; masked: string; is_active: boolean };

export type Insights = {
  totalCalls: number;
  avgLatencyMs: number;
  byAction: { action: string; count: number; avgLatencyMs: number }[];
  byModel: { model: string; count: number }[];
  scoreDistribution: { label: string; count: number }[];
};

async function getJSON<T>(url: string): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url);
  } catch (networkErr) {
    const msg = networkErr instanceof Error ? networkErr.message : String(networkErr);
    throw new Error(`Network error: ${msg}`);
  }
  if (!res.ok) {
    throw new Error(`Request failed (${res.status})`);
  }
  let data: unknown;
  try {
    data = await res.json();
  } catch (parseErr) {
    const msg = parseErr instanceof Error ? parseErr.message : String(parseErr);
    throw new Error(`Parse error: ${msg}`);
  }
  const envelope = data && typeof data === 'object' ? data as { success?: boolean; error?: unknown } : null;
  if (!envelope?.success) {
    const detail = typeof envelope?.error === 'string' ? envelope.error : 'unknown';
    throw new Error(detail === 'unknown' ? 'Request failed' : detail);
  }
  return data as T;
}

type JobsPage = { jobs: Job[]; take: number; skip: number; total: number };
type JobScope = 'all' | 'applications';

export const useJobs = () =>
  useQuery({
    queryKey: ['jobs', 'list', { take: 500, skip: 0 }],
    queryFn: () => getJSON<JobsPage>('/api/jobs?take=500&skip=0'),
  });

export const useJobsInfinite = (scope: JobScope = 'all') =>
  useInfiniteQuery<JobsPage>({
    queryKey: ['jobs', scope],
    queryFn: ({ pageParam = 0 }) => getJSON<JobsPage>(`/api/jobs?take=200&skip=${pageParam}&scope=${scope}`),
    initialPageParam: 0,
    getNextPageParam: (lastPage) =>
      lastPage.jobs.length === lastPage.take ? lastPage.skip + lastPage.take : undefined,
  });

export const useRuns = () =>
  useQuery({ queryKey: ['runs'], queryFn: () => getJSON<{ runs: Run[] }>('/api/runs') });

export const useApplyRuns = () =>
  useQuery({ queryKey: ['apply-runs'], queryFn: () => getJSON<{ runs: ApplyRun[] }>('/api/apply/runs') });

export const useApplyWorklist = () =>
  useQuery({ queryKey: ['worklist'], queryFn: () => getJSON<ApplyWorklist>('/api/apply/worklist') });

export const useKeys = () =>
  useQuery({ queryKey: ['keys'], queryFn: () => getJSON<{ keys: ApiKeyInfo[] }>('/api/keys') });

export const useInsights = () =>
  useQuery({ queryKey: ['insights'], queryFn: () => getJSON<{ insights: Insights }>('/api/insights') });

export const useProfile = () =>
  useQuery({ queryKey: ['profile'], queryFn: () => getJSON<Record<string, unknown>>('/api/profile') });

export type Waitpoint = {
  id: string;
  job_key: string;
  kind: 'APPROVE_DRAFT' | 'ANSWER_QUESTION' | 'SOLVE_CAPTCHA' | 'CONFIRM_SUBMIT' | string;
  prompt: unknown;
  status: string;
  created_at: string;
  expires_at: string | null;
  job?: { id: string; title: string; company: string; status: string; apply_target?: string | null; url?: string | null } | null;
};

export const useWaitpoints = () =>
  useQuery({
    queryKey: ['waitpoints'],
    queryFn: () => getJSON<{ waitpoints: Waitpoint[] }>('/api/waitpoints'),
  });

export type Budget = { dayUsd: number; dayCap: number; runCap: number };

export const useBudget = () =>
  useQuery({ queryKey: ['budget'], queryFn: () => getJSON<{ budget: Budget }>('/api/budget') });

export type Strategy = {
  employer_wants?: string[];
  candidate_angle?: string;
  key_points?: string[];
  tone?: string;
};

export function parseStrategy(json: string | null): Strategy | null {
  if (!json) return null;
  try {
    return JSON.parse(json) as Strategy;
  } catch {
    return null;
  }
}
