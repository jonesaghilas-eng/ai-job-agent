'use client';

import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  ArrowUpRight,
  Bot,
  CircleStop,
  Clock3,
  FileCheck2,
  ListChecks,
  Loader2,
  Pause,
  Play,
  RefreshCw,
  Search,
  ShieldCheck,
  WalletCards,
} from 'lucide-react';
import { toast } from 'sonner';
import { JobReportDialog } from '@/components/autopilot/job-report-dialog';
import { StatusPill } from '@/app/applications/status-pill';
import { Alert, AlertTitle, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { PageHeader } from '@/components/ui/page-header';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Textarea } from '@/components/ui/textarea';
import { cn } from '@/lib/utils';

type RunRow = {
  id: string;
  run_type: 'DISCOVERY' | 'APPLICATION' | 'LEGACY';
  status: string;
  goal: string;
  instructions: string | null;
  deadline_at: string | null;
  daily_verified_limit: number;
  budget_usd: number;
  spent_usd: number;
  strategy_json: unknown;
  paused_reason: string | null;
  created_at: string;
  updated_at: string;
};

type RunJob = {
  id: string;
  title: string;
  company: string;
  location: string | null;
  score: number | null;
  status: string;
  source: string | null;
  apply_method: string | null;
  url: string;
  apply_target: string | null;
};

type EvaluationTask = {
  id: string;
  job_id: string;
  kind: string;
  status: string;
  phase: string | null;
  result: unknown;
  attempt_count: number;
  last_error: string | null;
  created_at: string;
  updated_at: string;
  job: RunJob | null;
};

type DurableAssessment = {
  id: string;
  job_id: string;
  profile_snapshot_id: string;
  input_hash: string;
  scorer_version: string;
  assessment: unknown;
  score: number;
  quality_score: number;
  confidence: number;
  legitimacy_risk: string;
  decision: string;
};

type ApplyTask = {
  id: string;
  job_id: string;
  status: string;
  phase: string | null;
  provider: string | null;
  attempt_count: number;
  live_view_url: string | null;
  stage_report: unknown;
  last_error: string | null;
  created_at: string;
  updated_at: string;
  job: RunJob | null;
};

type RunDetail = RunRow & {
  counts: { evaluation: Record<string, number>; apply: Record<string, number> };
  evaluationTasks: EvaluationTask[];
  assessments: DurableAssessment[];
  shortlistEntries: Array<{ id: string; job_id: string; assessment_id: string; status: string }>;
  profileSnapshots: Array<{ id: string; version: number; snapshot_hash: string; status: string }>;
  applyRuns: Array<{ id: string; status: string; tasks: ApplyTask[] }>;
  searchRuns: Array<{ id: string; jobs_fetched: number; jobs_scored: number; jobs_ranked: number }>;
};

type WorkerEvent = {
  id: string;
  job_key: string;
  type: string;
  payload: unknown;
  source: string | null;
  task_id: string | null;
  sequence: number | null;
  event_code: string | null;
  display_text: string | null;
  diagnostics: unknown;
  occurred_at: string;
};

const ACTIVE_RUN_STATES = new Set(['PLANNING', 'RUNNING', 'PAUSED']);
const ACTIVE_TASK_STATES = new Set(['QUEUED', 'PREPARING', 'BROWSER_RUNNING', 'RETRY_SCHEDULED']);
const DURATION_OPTIONS = [
  { value: 1, label: '1 min' },
  { value: 10, label: '10 min' },
  { value: 60, label: '1 tim' },
  { value: 240, label: '4 tim' },
  { value: 480, label: '8 tim' },
];

async function json<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { cache: 'no-store', ...init });
  const data = await response.json().catch(() => null) as ({ success?: boolean; error?: string } & T) | null;
  if (!response.ok || !data?.success) throw new Error(data?.error ?? `Anropet misslyckades (${response.status})`);
  return data;
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function percentage(value: unknown): string {
  const number = Number(value);
  return Number.isFinite(number) ? `${Math.round(number * 100)}` : '—';
}

function runStatus(status: string): string {
  return ({ PLANNING: 'Planerar', RUNNING: 'Arbetar', PAUSED: 'Pausad', COMPLETED: 'Slutförd', CANCELLED: 'Avslutad', FAILED_SYSTEM: 'Systemfel' } as Record<string, string>)[status] ?? status;
}

function taskStatus(status: string): string {
  return ({
    FETCHED: 'Hittad', SCORED: 'Poängsatt',
    QUEUED: 'Köad', PREPARING: 'Förbereder', BROWSER_RUNNING: 'Browser arbetar', RETRY_SCHEDULED: 'Återförsök',
    BLOCKED_HUMAN: 'Behöver svar', SUBMIT_UNVERIFIED: 'Inväntar kvitto', SUBMITTED_VERIFIED: 'Verifierat skickad',
    FAILED: 'Misslyckad', SKIPPED: 'Överhoppad', RUNNING: 'Arbetar', COMPLETED: 'Klar',
  } as Record<string, string>)[status] ?? status;
}

function eventText(event: WorkerEvent): { title: string; detail: string | null } {
  const payload = object(event.payload);
  const title = event.display_text
    ?? (typeof payload.step === 'string' ? payload.step : null)
    ?? ({ ERROR: 'Arbetssteget misslyckades', QUEUED: 'Köad', SCORED: 'Poängsatt', DRAFTED: 'Utkast klart', SUBMITTED: 'Verifierat skickad' } as Record<string, string>)[event.type]
    ?? 'Worker-händelse';
  const rawDetail = typeof payload.detail === 'string' ? payload.detail : null;
  const code = event.event_code;
  if (event.type !== 'ERROR' && !code?.includes('FAILED') && !code?.includes('RETRY')) return { title, detail: rawDetail };
  const stable = ({
    SCORE_BATCH_RETRY: 'Modellsvar kunde inte valideras. Uppgiften ligger kvar och återförsöks.',
    PAGE_LOAD_FAILED: 'Ansökningssidan svarade inte. Workern försöker igen med samma profil.',
    EMPTY_FORM_STEP_LOOP: 'Samma formulärsteg upprepades. Nästa browsermotor tar över.',
    SUBMIT_UNVERIFIED: 'Submit klickades, men Nexus väntar på ett riktigt kvitto innan jobbet räknas som skickat.',
  } as Record<string, string>)[code ?? ''];
  return { title, detail: stable ?? rawDetail ?? 'Diagnostik är sparad och uppgiften fortsätter enligt retry-policyn.' };
}

function eventEngine(event: WorkerEvent): string | null {
  const haystack = `${event.display_text ?? ''} ${JSON.stringify(event.payload)}`;
  if (/skyvern/i.test(haystack)) return 'Skyvern';
  if (/stagehand|ai-agent/i.test(haystack)) return 'Stagehand';
  if (/gmail/i.test(haystack)) return 'Gmail';
  if (/browser|playwright|formulär|fält|submit/i.test(haystack)) return 'Playwright';
  if (/poäng|strategi|utkast|modell/i.test(haystack)) return 'DeepSeek';
  return null;
}

function formatTime(value: string): string {
  return new Intl.DateTimeFormat('sv-SE', { hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(new Date(value));
}

function useRunEvents(runId: string | null) {
  const [state, setState] = useState<{ runId: string | null; events: WorkerEvent[]; connected: boolean }>({
    runId: null, events: [], connected: false,
  });
  useEffect(() => {
    if (!runId) return;
    const source = new EventSource(`/api/v1/events/stream?runId=${encodeURIComponent(runId)}`);
    const onEvent = (message: MessageEvent<string>) => {
      try {
        const event = JSON.parse(message.data) as WorkerEvent;
        setState((current) => {
          const events = current.runId === runId ? current.events : [];
          if (events.some((item) => item.id === event.id)) return { runId, events, connected: true };
          return { runId, events: [...events, event].slice(-300), connected: true };
        });
      } catch { /* malformed telemetry */ }
    };
    source.addEventListener('worker-event', onEvent as EventListener);
    source.onopen = () => setState((current) => ({ runId, events: current.runId === runId ? current.events : [], connected: true }));
    source.onerror = () => setState((current) => ({ runId, events: current.runId === runId ? current.events : [], connected: false }));
    return () => { source.removeEventListener('worker-event', onEvent as EventListener); source.close(); };
  }, [runId]);
  return state.runId === runId ? { events: state.events, connected: state.connected } : { events: [], connected: false };
}

// ─── Discovery run controls (per-tab) ──────────────────────────────────────

function useDiscoveryRun() {
  const runsQuery = useQuery({
    queryKey: ['autopilot-runs'],
    queryFn: () => json<{ runs: RunRow[] }>('/api/v1/autopilot-runs?runType=DISCOVERY&limit=20'),
    refetchInterval: 4_000,
  });
  const runs = (runsQuery.data?.runs ?? []).filter((r) => r.run_type === 'DISCOVERY');
  const active = runs.find((r) => ACTIVE_RUN_STATES.has(r.status)) ?? null;
  return { runs, active, isLoading: runsQuery.isLoading };
}

function useApplicationRun() {
  const runsQuery = useQuery({
    queryKey: ['autopilot-runs'],
    queryFn: () => json<{ runs: RunRow[] }>('/api/v1/autopilot-runs?runType=APPLICATION&limit=20'),
    refetchInterval: 4_000,
  });
  const runs = (runsQuery.data?.runs ?? []).filter((r) => r.run_type === 'APPLICATION');
  const active = runs.find((r) => ACTIVE_RUN_STATES.has(r.status)) ?? null;
  return { runs, active, isLoading: runsQuery.isLoading };
}

// ─── Main component ────────────────────────────────────────────────────────

export function AutopilotClient() {
  const queryClient = useQueryClient();
  const [tab, setTab] = useState('jobs');
  const [now, setNow] = useState<number | null>(null);

  // Discovery state
  const discovery = useDiscoveryRun();
  const [discoveryGoal, setDiscoveryGoal] = useState('Hitta och rangordna relevanta jobb');
  const [discoveryInstructions, setDiscoveryInstructions] = useState('');
  const [discoveryDuration, setDiscoveryDuration] = useState(60);

  // Application state
  const application = useApplicationRun();
  const [applicationGoal, setApplicationGoal] = useState('Ansök till valda jobb');
  const [applicationInstructions, setApplicationInstructions] = useState('');
  const [applicationDuration, setApplicationDuration] = useState(60);
  const [selectedJobs, setSelectedJobs] = useState<Set<string>>(new Set());

  // Shared
  const [jobSearch, setJobSearch] = useState('');
  const [visibleCount, setVisibleCount] = useState(10);
  const [reportJobId, setReportJobId] = useState<string | null>(null);

  // Active run for the current tab
  const activeRun = tab === 'applications' ? application.active : discovery.active;
  const runId = activeRun?.id ?? null;

  // Run detail for the active run
  const runQuery = useQuery({
    queryKey: ['autopilot-run', runId],
    queryFn: () => json<{ run: RunDetail }>(`/api/v1/autopilot-runs/${runId}`),
    enabled: Boolean(runId),
    refetchInterval: 2_500,
  });
  const run = runQuery.data?.run ?? null;

  const { events, connected } = useRunEvents(runId);

  // Jobs from the active discovery run (not global /api/jobs)
  const discoveredJobs = useMemo(() => {
    const tasks = run?.evaluationTasks ?? [];
    const seen = new Set<string>();
    const jobs: (RunJob & { taskStatus: string; taskKind: string })[] = [];
    for (const t of tasks) {
      if (!t.job || seen.has(t.job_id)) continue;
      seen.add(t.job_id);
      jobs.push({ ...t.job, taskStatus: t.status, taskKind: t.kind });
    }
    return jobs;
  }, [run]);

  const discoveredSearchNeedle = jobSearch.trim().toLocaleLowerCase('sv');
  const filteredDiscoveredJobs = useMemo(() => {
    if (!discoveredSearchNeedle) return discoveredJobs;
    return discoveredJobs.filter((job) =>
      `${job.title} ${job.company} ${job.location ?? ''} ${job.source ?? ''}`.toLocaleLowerCase('sv').includes(discoveredSearchNeedle)
    );
  }, [discoveredJobs, discoveredSearchNeedle]);
  const visibleDiscoveredJobs = filteredDiscoveredJobs.slice(0, visibleCount);
  const canLoadMoreDiscovered = visibleDiscoveredJobs.length < filteredDiscoveredJobs.length;

  const applyTasks = useMemo(() => run?.applyRuns.flatMap((ar) => ar.tasks) ?? [], [run]);
  const evaluationByJob = useMemo(() => {
    const map = new Map<string, EvaluationTask[]>();
    for (const task of run?.evaluationTasks ?? []) map.set(task.job_id, [...(map.get(task.job_id) ?? []), task]);
    return map;
  }, [run]);

  const selectionRows = [...evaluationByJob.entries()].map(([jobId, tasks]) => ({
    jobId,
    job: tasks.find((t) => t.job)?.job ?? null,
    score: tasks.find((t) => t.kind === 'SCORE_JOB') ?? null,
    assessment: run?.assessments.find((a) => a.job_id === jobId && a.decision !== 'INVALIDATED') ?? null,
    strategy: tasks.find((t) => t.kind === 'BUILD_STRATEGY') ?? null,
    draft: tasks.find((t) => t.kind === 'DRAFT_APPLICATION') ?? null,
  }));

  const currentApplyTask = applyTasks.find((t) => ['PREPARING', 'BROWSER_RUNNING'].includes(t.status)) ?? null;
  const currentEvaluation = run?.evaluationTasks.find((t) => t.status === 'RUNNING') ?? null;
  const nextInQueue = run?.evaluationTasks.find((t) => ['QUEUED', 'RETRY_SCHEDULED'].includes(t.status))?.job
    ?? applyTasks.find((t) => ['QUEUED', 'RETRY_SCHEDULED'].includes(t.status))?.job
    ?? null;
  const currentJob = currentApplyTask?.job ?? currentEvaluation?.job ?? nextInQueue;
  const currentEvent = events.at(-1) ?? null;
  const queued = applyTasks.filter((t) => ['QUEUED', 'RETRY_SCHEDULED', 'PREPARING', 'BROWSER_RUNNING'].includes(t.status)).length
    + (run?.evaluationTasks.filter((t) => ['QUEUED', 'RETRY_SCHEDULED', 'RUNNING'].includes(t.status)).length ?? 0);
  const verified = applyTasks.filter((t) => t.status === 'SUBMITTED_VERIFIED').length;
  const blockers = applyTasks.filter((t) => t.status === 'BLOCKED_HUMAN').length;
  const unverified = applyTasks.filter((t) => t.status === 'SUBMIT_UNVERIFIED').length;
  const isActive = Boolean(activeRun && ACTIVE_RUN_STATES.has(activeRun.status));
  const latestStrategy = object(run?.strategy_json);
  const searchQueries = Array.isArray(latestStrategy.queries) ? latestStrategy.queries.filter((v): v is string => typeof v === 'string') : [];

  const remainingLabel = !run?.deadline_at ? 'Ingen deadline' : now === null ? 'Beräknar…' : (() => {
    const ms = Math.max(0, new Date(run.deadline_at).getTime() - now);
    return ms === 0 ? 'Tiden är slut' : `${Math.floor(ms / 3_600_000)}t ${Math.floor((ms % 3_600_000) / 60_000)}m`;
  })();

  // Timer
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, []);

  const refresh = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['autopilot-runs'] }),
      queryClient.invalidateQueries({ queryKey: ['autopilot-run'] }),
    ]);
  };

  // Quick fetch: start a 1-minute discovery run
  const quickFetchMutation = useMutation({
    mutationFn: () => json<{ run: RunDetail }>('/api/v1/discovery-runs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        goal: 'Snabb hämtning',
        durationMinutes: 1,
      }),
    }),
    onSuccess: async () => {
      toast.success('Hämtar jobb...');
      await refresh();
    },
    onError: (error) => toast.error(error.message),
  });

  // ─── Discovery mutations ───────────────────────────────────────────────

  const startDiscoveryMutation = useMutation({
    mutationFn: () => json<{ run: RunDetail }>('/api/v1/discovery-runs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        goal: discoveryGoal,
        instructions: discoveryInstructions || undefined,
        durationMinutes: discoveryDuration,
      }),
    }),
    onSuccess: async () => {
      toast.success('Jobbflödet startade');
      await refresh();
    },
    onError: (error) => toast.error(error.message),
  });

  // ─── Application mutations ─────────────────────────────────────────────

  const startApplicationMutation = useMutation({
    mutationFn: () => {
      const jobIds = [...selectedJobs];
      if (!jobIds.length) throw new Error('Välj minst ett jobb från jobblistan först.');
      return json<{ run: RunDetail }>('/api/v1/application-runs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          goal: applicationGoal,
          instructions: applicationInstructions || undefined,
          durationMinutes: applicationDuration,
          jobIds,
        }),
      });
    },
    onSuccess: async () => {
      setSelectedJobs(new Set());
      toast.success('Ansökningskön startade');
      await refresh();
    },
    onError: (error) => toast.error(error.message),
  });

  // ─── Shared actions (pause/resume/cancel) ──────────────────────────────

  const actionMutation = useMutation({
    mutationFn: (action: 'PAUSE' | 'RESUME' | 'CANCEL') => json<{ run: RunDetail }>(`/api/v1/autopilot-runs/${runId}/actions`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action }),
    }),
    onSuccess: async (data) => { toast.success(runStatus(data.run.status)); await refresh(); },
    onError: (error) => toast.error(error.message),
  });

  // ─── Render ────────────────────────────────────────────────────────────

  const tabLabel = tab === 'applications' ? 'Ansökningskö' : 'Jobbflöde';

  return (
    <div className="mx-auto w-full max-w-[1440px] px-3 py-4 md:px-5 lg:px-6">
      <PageHeader
        className="mb-4"
        title="Autopilot"
        description={
          activeRun?.goal
            ? `${tabLabel}: ${activeRun.goal}`
            : 'Två separata arbetsflöden — Jobbflöde hämtar och poängsätter. Ansökningskö ansöker.'
        }
        actions={
          <>
            {activeRun?.status === 'RUNNING' && (
              <Button variant="outline" onClick={() => actionMutation.mutate('PAUSE')} disabled={actionMutation.isPending}>
                <Pause className="size-4" /> Pausa {tabLabel.toLowerCase()}
              </Button>
            )}
            {activeRun?.status === 'PAUSED' && (
              <Button onClick={() => actionMutation.mutate('RESUME')} disabled={actionMutation.isPending}>
                <Play className="size-4" /> Fortsätt {tabLabel.toLowerCase()}
              </Button>
            )}
            {isActive && (
              <Button variant="destructive" onClick={() => actionMutation.mutate('CANCEL')} disabled={actionMutation.isPending}>
                <CircleStop className="size-4" /> Avsluta
              </Button>
            )}
            <Button variant="ghost" size="icon" aria-label="Uppdatera" onClick={refresh}>
              <RefreshCw className="size-4" />
            </Button>
          </>
        }
      />

      {activeRun?.paused_reason && (
        <Alert variant="warning" className="mb-4 p-3">
          <AlertTitle>{tabLabel} behöver åtgärdas</AlertTitle>
          <AlertDescription>{activeRun.paused_reason}</AlertDescription>
        </Alert>
      )}

      {/* ── Per-tab status bar ─────────────────────────────────────────── */}
      {activeRun && (() => {
        const items = tab === 'jobs'
          ? [
              { label: 'Återstående', value: remainingLabel, Icon: Clock3 },
              { label: 'Kostnad', value: `$${Number(run?.spent_usd ?? 0).toFixed(3)} / $${Number(run?.budget_usd ?? 0.01).toFixed(3)}`, Icon: WalletCards },
              { label: 'Hittade', value: String(run?.searchRuns.reduce((s, sr) => s + sr.jobs_fetched, 0) ?? 0), Icon: Search },
              { label: 'Poängsatta', value: String(run?.searchRuns.reduce((s, sr) => s + sr.jobs_scored, 0) ?? 0), Icon: Bot },
              { label: 'Shortlist', value: String(run?.shortlistEntries.filter((e) => e.status === 'SHORTLISTED').length ?? 0), Icon: ListChecks },
              { label: 'Profilv.', value: run?.profileSnapshots.at(-1)?.version ? `v${run.profileSnapshots.at(-1)?.version}` : '—', Icon: ShieldCheck },
            ]
          : [
              { label: 'Återstående', value: remainingLabel, Icon: Clock3 },
              { label: 'Kostnad', value: `$${Number(run?.spent_usd ?? 0).toFixed(3)} / $${Number(run?.budget_usd ?? 0.01).toFixed(3)}`, Icon: WalletCards },
              { label: 'I kö', value: String(queued), Icon: ListChecks },
              { label: 'Aktivt', value: currentJob?.title ?? '—', Icon: Bot },
              { label: 'Verifierade', value: String(verified), Icon: ShieldCheck },
              { label: 'Blockerare', value: `${blockers} · ${unverified} osäkra`, Icon: AlertTriangle },
            ];
        return (
          <Card size="sm" className="mb-4 py-0">
            <CardContent className="px-3 py-2">
              <section aria-label={`${tabLabel} status`} className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
                {items.map(({ label, value, Icon }) => (
                  <div key={label} className="flex min-w-0 flex-col gap-1 rounded-lg border bg-background px-2.5 py-2">
                    <p className="flex items-center gap-1 text-[11px] text-muted-foreground">
                      <Icon className="size-3" />{label}
                    </p>
                    <p className="line-clamp-2 text-sm font-semibold leading-snug">{value}</p>
                  </div>
                ))}
              </section>
            </CardContent>
          </Card>
        );
      })()}

      {/* ── Tabs ────────────────────────────────────────────────────────── */}
      <Tabs value={tab} onValueChange={setTab} className="gap-3">
        <TabsList variant="line" className="w-full justify-start">
          <TabsTrigger value="jobs"><Search className="size-4" /> Jobbflöde</TabsTrigger>
          <TabsTrigger value="applications"><FileCheck2 className="size-4" /> Ansökningskö</TabsTrigger>
        </TabsList>

        {/* ═══════════════════════════════════════════════════════════════
            JOBBFLÖDE — Discovery only
            ═══════════════════════════════════════════════════════════════ */}
        <TabsContent value="jobs" className="space-y-3">
          {!discovery.active && !discovery.isLoading && (
            <Alert variant="info" className="p-3">
              <AlertTitle>Ingen aktiv jobbsökning</AlertTitle>
              <AlertDescription>
                Starta ett jobbflöde för att hitta och poängsätta jobb mot din profil. Inga ansökningar skickas i detta flöde.
              </AlertDescription>
            </Alert>
          )}

          <div className="grid items-start gap-3 lg:grid-cols-[minmax(0,1.2fr)_minmax(20rem,1fr)]">
            {/* Start discovery form */}
            <Card size="sm">
              <CardHeader className="pb-2">
                <CardTitle>{discovery.active ? 'Aktiv jobbsökning' : 'Hämta jobb'}</CardTitle>
                <CardDescription>
                  {discovery.active
                    ? `Status: ${runStatus(discovery.active.status)}. Stoppa för att hämta igen.`
                    : 'Hämta jobb från alla källor och poängsätt mot din profil.'}
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-3">
                <div className="flex gap-2">
                  <Button
                    onClick={() => quickFetchMutation.mutate()}
                    disabled={(isActive && tab === 'jobs') || quickFetchMutation.isPending}
                    variant="default"
                    className="flex-1"
                  >
                    {quickFetchMutation.isPending ? <Loader2 className="animate-spin size-4" /> : <Search className="size-4" />}
                    Hämta nu
                  </Button>
                </div>
                <p className="text-xs text-muted-foreground">
                  Eller schemalägg en längre sökning:
                </p>
                <label className="block space-y-1 text-sm font-medium">
                  Mål
                  <Input value={discoveryGoal} onChange={(e) => setDiscoveryGoal(e.target.value)} disabled={isActive && tab === 'jobs'} />
                </label>
                <label className="block space-y-1 text-sm font-medium">
                  Extra instruktion (valfri)
                  <Textarea
                    value={discoveryInstructions}
                    onChange={(e) => setDiscoveryInstructions(e.target.value)}
                    disabled={isActive && tab === 'jobs'}
                    rows={2}
                    className="min-h-12"
                    placeholder="Ex: prioritera butikschef i Stockholm denna körning."
                  />
                </label>
                <div>
                  <p className="mb-2 text-sm font-medium">Körtid</p>
                  <div className="grid grid-cols-5 overflow-hidden rounded-lg border border-border">
                    {DURATION_OPTIONS.map((opt) => (
                      <button
                        key={opt.value}
                        type="button"
                        onClick={() => setDiscoveryDuration(opt.value)}
                        disabled={isActive && tab === 'jobs'}
                        className={cn(
                          'h-8 border-r border-border px-2 text-xs font-medium transition-colors last:border-r-0',
                          discoveryDuration === opt.value ? 'bg-primary text-primary-foreground' : 'bg-background hover:bg-muted'
                        )}
                      >{opt.label}</button>
                    ))}
                  </div>
                </div>
                <Button
                  onClick={() => startDiscoveryMutation.mutate()}
                  disabled={(isActive && tab === 'jobs') || startDiscoveryMutation.isPending || !discoveryGoal.trim()}
                  variant="outline"
                >
                  {startDiscoveryMutation.isPending ? <Loader2 className="animate-spin size-4" /> : <Clock3 className="size-4" />}
                  Schemalägg sökning
                </Button>
              </CardContent>
            </Card>

            {/* Search strategy */}
            <Card size="sm">
              <CardHeader className="pb-2 flex flex-col gap-1 sm:flex-row sm:items-start sm:justify-between">
                <div>
                  <CardTitle>Sökstrategi</CardTitle>
                  <CardDescription>Kompilerad från CV, onboarding och profil.</CardDescription>
                </div>
                {Boolean(run?.strategy_json) && <Badge variant="secondary">Versionerad</Badge>}
              </CardHeader>
              <CardContent>
                {searchQueries.length ? (
                  <ol className="divide-y divide-border rounded-lg border border-border">
                    {searchQueries.slice(0, 4).map((q, i) => (
                      <li key={`${q}:${i}`} className="flex gap-3 px-3 py-2 text-sm">
                        <span className="w-5 shrink-0 font-mono text-xs text-muted-foreground">{String(i + 1).padStart(2, '0')}</span>
                        <span className="text-foreground">{q}</span>
                      </li>
                    ))}
                  </ol>
                ) : (
                  <p className="rounded-lg border border-border py-6 text-center text-sm text-muted-foreground">
                    Strategin skapas när jobbflödet startar.
                  </p>
                )}
              </CardContent>
            </Card>
          </div>

          {/* Fetched jobs table — scoped to active discovery run */}
          <Card size="sm">
            <CardHeader className="pb-2 flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
              <div>
                <CardTitle>Hämtade jobb</CardTitle>
                <CardDescription>
                  {discovery.active
                    ? `${discoveredJobs.length} jobb i denna körning. Markera och flytta till ansökningskön.`
                    : 'Klicka på Hämta nu för att se jobb här.'}
                </CardDescription>
              </div>
              <div className="flex flex-col gap-2 sm:flex-row">
                <label className="relative min-w-56">
                  <span className="sr-only">Sök bland hämtade jobb</span>
                  <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
                  <Input value={jobSearch} onChange={(e) => setJobSearch(e.target.value)} placeholder="Sök roll, företag, plats" className="pl-9" />
                </label>
                <Button
                  variant="default"
                  disabled={!selectedJobs.size}
                  onClick={() => setTab('applications')}
                >
                  <ArrowUpRight className="size-4" /> Till ansökningskö ({selectedJobs.size})
                </Button>
              </div>
            </CardHeader>
            <CardContent className="p-0">
              <Table className="[&_td]:p-2.5 [&_th]:p-2.5">
                <TableHeader>
                  <TableRow>
                    <TableHead className="w-10"><span className="sr-only">Välj</span></TableHead>
                    <TableHead>Roll</TableHead>
                    <TableHead>Plats</TableHead>
                    <TableHead>Källa</TableHead>
                    <TableHead>Match</TableHead>
                    <TableHead>Status</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {!runQuery.isLoading && visibleDiscoveredJobs.length === 0 && (
                    <TableRow>
                      <TableCell colSpan={6} className="py-10 text-center text-muted-foreground">
                        {discovery.active
                          ? 'Jobbflödet arbetar... väntar på resultat.'
                          : discoveredSearchNeedle
                            ? 'Inga jobb matchar sökningen.'
                            : 'Klicka på Hämta nu för att börja.'}
                      </TableCell>
                    </TableRow>
                  )}
                  {visibleDiscoveredJobs.map((job) => {
                    const disabled = ['APPLIED', 'REJECTED', 'DISCARDED'].includes(job.status);
                    return (
                      <TableRow key={job.id}>
                        <TableCell>
                          <input
                            type="checkbox"
                            aria-label={`Välj ${job.title}`}
                            disabled={disabled}
                            checked={selectedJobs.has(job.id)}
                            onChange={() => setSelectedJobs((cur) => {
                              const next = new Set(cur);
                              if (next.has(job.id)) next.delete(job.id); else next.add(job.id);
                              return next;
                            })}
                            className="size-4 accent-[var(--brand)]"
                          />
                        </TableCell>
                        <TableCell>
                          <p className="font-medium">{job.title}</p>
                          <p className="text-xs text-muted-foreground">{job.company}</p>
                        </TableCell>
                        <TableCell className="text-muted-foreground">{job.location ?? '—'}</TableCell>
                        <TableCell className="text-muted-foreground">{job.source ?? '—'}</TableCell>
                        <TableCell className="font-mono">{job.score == null ? '—' : Math.round(job.score * 100)}</TableCell>
                        <TableCell><StatusPill status={job.taskStatus} label={taskStatus(job.taskStatus)} /></TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </CardContent>
            <CardFooter className="flex flex-wrap items-center justify-between gap-3">
              <p className="text-sm text-muted-foreground">
                Visar {visibleDiscoveredJobs.length} av {filteredDiscoveredJobs.length} jobb{runQuery.isFetching ? ' · uppdaterar…' : ''}.
              </p>
              {canLoadMoreDiscovered && (
                <Button variant="outline" size="sm" onClick={() => setVisibleCount((c) => c + 30)}>Visa fler</Button>
              )}
            </CardFooter>
          </Card>

          {/* Assessment / shortlist table */}
          {selectionRows.length > 0 && (
            <Card size="sm">
              <CardHeader className="pb-2">
                <CardTitle>Kvalitetsurval</CardTitle>
                <CardDescription>
                  Förklarbar bedömning mot verifierad profil
                  {run?.profileSnapshots.at(-1)?.version ? ` · v${run.profileSnapshots.at(-1)?.version}` : ''}.
                </CardDescription>
              </CardHeader>
              <CardContent className="p-0">
                <Table className="[&_td]:p-2.5 [&_th]:p-2.5">
                  <TableHeader>
                    <TableRow>
                      <TableHead>Roll</TableHead>
                      <TableHead>Källa</TableHead>
                      <TableHead>Match</TableHead>
                      <TableHead>Kvalitet</TableHead>
                      <TableHead>Säkerhet</TableHead>
                      <TableHead>Risk</TableHead>
                      <TableHead>Beslut</TableHead>
                      <TableHead>Förklaring</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {selectionRows.map((row) => {
                      const result = object(row.assessment?.assessment ?? row.score?.result);
                      const hardConflicts = Array.isArray(result.hard_conflicts)
                        ? result.hard_conflicts.filter((v): v is string => typeof v === 'string')
                        : [];
                      const reasoning = typeof result.reasoning === 'string' ? result.reasoning : '';
                      return (
                        <TableRow key={row.jobId}>
                          <TableCell>
                            <p className="font-medium">{row.job?.title ?? row.jobId}</p>
                            <p className="text-xs text-muted-foreground">{row.job?.company ?? '—'}</p>
                          </TableCell>
                          <TableCell className="text-muted-foreground">{row.job?.source ?? '—'}</TableCell>
                          <TableCell className="font-mono font-medium">{row.job?.score == null ? percentage(result.score) : Math.round(row.job.score * 100)}</TableCell>
                          <TableCell className="font-mono">{percentage(result.quality_score)}</TableCell>
                          <TableCell className="font-mono">{percentage(result.confidence)}</TableCell>
                          <TableCell>{typeof result.legitimacy_risk === 'string' ? result.legitimacy_risk : '—'}</TableCell>
                          <TableCell>
                            <StatusPill
                              status={row.assessment?.decision ?? row.score?.phase ?? row.score?.status ?? 'QUEUED'}
                              label={row.assessment?.decision === 'SHORTLISTED' ? 'Shortlist' : taskStatus(row.assessment?.decision ?? row.score?.phase ?? row.score?.status ?? 'QUEUED')}
                            />
                          </TableCell>
                          <TableCell className="max-w-80">
                            <p className="line-clamp-2 text-xs leading-5 text-muted-foreground" title={reasoning}>
                              {hardConflicts.length > 0 ? `Konflikt: ${hardConflicts.join(', ')}` : reasoning || 'Inväntar bedömning'}
                            </p>
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              </CardContent>
            </Card>
          )}
        </TabsContent>

        {/* ═══════════════════════════════════════════════════════════════
            ANSÖKNINGSKÖ — Application only
            ═══════════════════════════════════════════════════════════════ */}
        <TabsContent value="applications" className="space-y-3">
          {!application.active && !application.isLoading && (
            <Alert variant="info" className="p-3">
              <AlertTitle>Ingen aktiv ansökningskörning</AlertTitle>
              <AlertDescription>
                Välj jobb i Jobbflödet först, starta sedan en ansökningskörning här. Inga jobb söks upp i detta flöde.
              </AlertDescription>
            </Alert>
          )}

          {/* Start application form */}
          <Card size="sm">
            <CardHeader className="pb-2">
              <CardTitle>{application.active ? 'Aktiv ansökningskörning' : 'Starta ansökningskö'}</CardTitle>
              <CardDescription>
                {application.active
                  ? `Status: ${runStatus(application.active.status)}. Stoppa för att starta en ny.`
                  : `Ansök till ${selectedJobs.size} valda jobb från Jobbflödet.`}
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              <label className="block space-y-1 text-sm font-medium">
                Mål
                <Input value={applicationGoal} onChange={(e) => setApplicationGoal(e.target.value)} disabled={isActive && tab === 'applications'} />
              </label>
              <label className="block space-y-1 text-sm font-medium">
                Extra instruktion (valfri)
                <Textarea
                  value={applicationInstructions}
                  onChange={(e) => setApplicationInstructions(e.target.value)}
                  disabled={isActive && tab === 'applications'}
                  rows={2}
                  className="min-h-12"
                  placeholder="Ex: använd det svenska CV:t, nämn inte löneanspråk."
                />
              </label>
              <div>
                <p className="mb-2 text-sm font-medium">Körtid</p>
                <div className="grid grid-cols-5 overflow-hidden rounded-lg border border-border">
                  {DURATION_OPTIONS.map((opt) => (
                    <button
                      key={opt.value}
                      type="button"
                      onClick={() => setApplicationDuration(opt.value)}
                      disabled={isActive && tab === 'applications'}
                      className={cn(
                        'h-8 border-r border-border px-2 text-xs font-medium transition-colors last:border-r-0',
                        applicationDuration === opt.value ? 'bg-primary text-primary-foreground' : 'bg-background hover:bg-muted'
                      )}
                    >{opt.label}</button>
                  ))}
                </div>
              </div>
              <Button
                onClick={() => startApplicationMutation.mutate()}
                disabled={(isActive && tab === 'applications') || startApplicationMutation.isPending || !selectedJobs.size}
              >
                {startApplicationMutation.isPending ? <Loader2 className="animate-spin size-4" /> : <FileCheck2 className="size-4" />}
                Starta ansökningskö ({selectedJobs.size} jobb)
              </Button>
              {!selectedJobs.size && !application.active && (
                <p className="text-xs text-muted-foreground">
                  Gå till <button type="button" className="underline" onClick={() => setTab('jobs')}>Jobbflödet</button> och markera jobb först.
                </p>
              )}
            </CardContent>
          </Card>

          {/* Worker events + task queue (only when a run is active) */}
          {runId && (
            <div className="grid items-start gap-3 xl:grid-cols-[minmax(0,1.35fr)_minmax(20rem,0.65fr)]">
              {/* Live event log */}
              <Card size="sm">
                <CardHeader className="pb-2 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                  <div>
                    <CardTitle>Operativ logg</CardTitle>
                    <CardDescription>Direkt från worker-events.</CardDescription>
                  </div>
                  <span className={cn('inline-flex items-center gap-1.5 text-xs', connected ? 'text-emerald-700' : 'text-muted-foreground')}>
                    <span className={cn('size-2 rounded-full', connected ? 'bg-emerald-500' : 'bg-muted-foreground')} />
                    {connected ? 'Live' : 'Återansluter'}
                  </span>
                </CardHeader>
                <CardContent className="space-y-3">
                  <div className="grid gap-px overflow-hidden rounded-lg border border-border bg-border sm:grid-cols-4">
                    {[
                      { label: 'Fas', value: currentApplyTask?.phase ?? currentEvaluation?.phase ?? run?.status ?? 'Idle' },
                      { label: 'Motor', value: currentEvent ? eventEngine(currentEvent) ?? 'Autopilot' : '—' },
                      { label: 'Sida', value: currentJob ? (() => { try { return new URL(currentJob.apply_target || currentJob.url).hostname; } catch { return 'Ansökningssida'; } })() : '—' },
                      { label: 'Nästa', value: currentApplyTask ? 'Slutför' : currentEvaluation ? 'Fortsätt' : queued ? 'Ta nästa' : 'Väntar' },
                    ].map(({ label, value }) => (
                      <div key={label} className="bg-background p-2.5">
                        <p className="text-[11px] text-muted-foreground">{label}</p>
                        <p className="mt-1 truncate text-sm font-medium">{value}</p>
                      </div>
                    ))}
                  </div>
                  <ol className="max-h-[420px] overflow-y-auto rounded-lg border border-border">
                    {[...events].reverse().map((ev) => {
                      const msg = eventText(ev);
                      const engine = eventEngine(ev);
                      return (
                        <li key={ev.id} className="grid grid-cols-[4.5rem_minmax(0,1fr)] gap-3 border-b border-border px-3 py-3 last:border-b-0 sm:grid-cols-[5rem_7rem_minmax(0,1fr)]">
                          <time className="font-mono text-xs text-muted-foreground">{formatTime(ev.occurred_at)}</time>
                          <span className="hidden text-xs text-muted-foreground sm:block">{engine ?? ev.source ?? 'System'}</span>
                          <div className="min-w-0">
                            <p className="text-sm font-medium">{msg.title}</p>
                            {msg.detail && <p className="mt-0.5 break-words text-xs leading-5 text-muted-foreground">{msg.detail}</p>}
                          </div>
                        </li>
                      );
                    })}
                    {!events.length && (
                      <li className="px-4 py-12 text-center text-sm text-muted-foreground">Väntar på första worker-eventet…</li>
                    )}
                  </ol>
                </CardContent>
              </Card>

              {/* Task queue */}
              <Card size="sm">
                <CardHeader className="pb-2">
                  <CardTitle>Arbetskö</CardTitle>
                  <CardDescription>Ett blockerat jobb stoppar inte resten.</CardDescription>
                </CardHeader>
                <CardContent>
                  <ol className="divide-y divide-border rounded-lg border border-border">
                    {applyTasks.map((task, i) => (
                      <li key={task.id} className="grid grid-cols-[2rem_minmax(0,1fr)] gap-2 px-3 py-2.5">
                        <span className="font-mono text-xs text-muted-foreground">{String(i + 1).padStart(2, '0')}</span>
                        <div className="min-w-0">
                          <p className="truncate text-sm font-medium">{task.job?.title ?? task.job_id}</p>
                          <div className="mt-1 flex flex-wrap items-center gap-2">
                            <StatusPill status={task.status} label={taskStatus(task.status)} />
                            <span className="text-xs text-muted-foreground">{task.provider ?? 'Generic'} · {task.attempt_count}/3</span>
                          </div>
                          {task.last_error && <p className="mt-1 line-clamp-2 text-xs text-muted-foreground">{task.last_error}</p>}
                        </div>
                      </li>
                    ))}
                    {!applyTasks.length && (
                      <li className="py-10 text-center text-sm text-muted-foreground">Kön är tom.</li>
                    )}
                  </ol>
                </CardContent>
              </Card>
            </div>
          )}

          {/* Results per job */}
          {applyTasks.filter((t) => !ACTIVE_TASK_STATES.has(t.status)).length > 0 && (
            <Card size="sm">
              <CardHeader className="pb-2">
                <CardTitle>Resultat</CardTitle>
                <CardDescription>Endast portal- eller arbetsgivarbekräftade submits räknas.</CardDescription>
              </CardHeader>
              <CardContent className="p-0">
                <Table className="[&_td]:p-2.5 [&_th]:p-2.5">
                  <TableHeader>
                    <TableRow>
                      <TableHead>Jobb</TableHead>
                      <TableHead>Portal</TableHead>
                      <TableHead>Status</TableHead>
                      <TableHead>Försök</TableHead>
                      <TableHead className="text-right">Rapport</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {applyTasks.filter((t) => !ACTIVE_TASK_STATES.has(t.status)).map((task) => (
                      <TableRow key={task.id}>
                        <TableCell>
                          <p className="font-medium">{task.job?.title ?? task.job_id}</p>
                          <p className="text-xs text-muted-foreground">{task.job?.company ?? '—'}</p>
                        </TableCell>
                        <TableCell className="text-muted-foreground">{task.provider ?? 'Generic'}</TableCell>
                        <TableCell><StatusPill status={task.status} label={taskStatus(task.status)} /></TableCell>
                        <TableCell className="font-mono">{task.attempt_count}</TableCell>
                        <TableCell className="text-right">
                          <Button size="sm" variant="outline" onClick={() => setReportJobId(task.job_id)}>Öppna <ArrowUpRight className="size-3" /></Button>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </CardContent>
            </Card>
          )}
        </TabsContent>
      </Tabs>

      <JobReportDialog jobId={reportJobId} open={Boolean(reportJobId)} onOpenChange={(open) => { if (!open) setReportJobId(null); }} />
    </div>
  );
}
