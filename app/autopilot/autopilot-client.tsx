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
  Plus,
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

type RecentJob = RunJob & { created_at: string; submission_verification?: string };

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

function liveRunError(run: RunDetail | null): { title: string; message: string } | null {
  if (!run) return null;
  const errors = [
    ...run.evaluationTasks.map((t) => t.last_error),
    ...run.applyRuns.flatMap((ar) => ar.tasks.map((t) => t.last_error)),
  ].filter((e): e is string => Boolean(e));
  const credit = errors.find((e) => /credits?|afford/i.test(e));
  if (credit) {
    return {
      title: 'OpenRouter har slut på credits',
      message: 'Agenten kan inte poängsätta eller skriva brev just nu. Ladda på credits på https://openrouter.ai/settings/credits, stoppa sedan det pågående uppdraget och starta ett nytt.'
    };
  }
  const paused = errors.find((e) => /temporarily paused|provider.*paused/i.test(e));
  if (paused) {
    return {
      title: 'OpenRouter är tillfälligt pausad',
      message: 'Providern pausades efter ett fel (t.ex. slut på credits). Vänta några minuter eller ladda på credits och starta om uppdraget.',
    };
  }
  const budget = errors.find((e) => /BUDGET_EXCEEDED/i.test(e));
  if (budget) {
    return {
      title: 'Budgettaket blockerar fortsättning',
      message: 'Uppdraget har nått eller överskridit det konfigurerade kostnadstaket. Avsluta uppdraget och starta ett nytt, eller justera budgettaket i konfigurationen.',
    };
  }
  return null;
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
    runId: null,
    events: [],
    connected: false,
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
      } catch { /* malformed telemetry must not break the cockpit */ }
    };
    source.addEventListener('worker-event', onEvent as EventListener);
    source.onopen = () => setState((current) => ({
      runId,
      events: current.runId === runId ? current.events : [],
      connected: true,
    }));
    source.onerror = () => setState((current) => ({
      runId,
      events: current.runId === runId ? current.events : [],
      connected: false,
    }));
    return () => {
      source.removeEventListener('worker-event', onEvent as EventListener);
      source.close();
    };
  }, [runId]);

  return state.runId === runId
    ? { events: state.events, connected: state.connected }
    : { events: [], connected: false };
}

export function AutopilotClient() {
  const queryClient = useQueryClient();
  const [pinnedRunId, setPinnedRunId] = useState<string | null>(null);
  const [tab, setTab] = useState('jobs');
  const [goal, setGoal] = useState('Hitta och rangordna relevanta jobb');
  const [instructions, setInstructions] = useState('');
  const [duration, setDuration] = useState(60);
  const [selectedJobs, setSelectedJobs] = useState<Set<string>>(new Set());
  const [reportJobId, setReportJobId] = useState<string | null>(null);
  const [jobSearch, setJobSearch] = useState('');
  const [visibleCount, setVisibleCount] = useState(10);
  const [now, setNow] = useState<number | null>(null);

  const runsQuery = useQuery({
    queryKey: ['autopilot-runs'],
    queryFn: () => json<{ runs: RunRow[] }>('/api/v1/autopilot-runs'),
    refetchInterval: 4_000,
  });
  const visibleRunType = tab === 'applications' ? 'APPLICATION' : 'DISCOVERY';
  const visibleRuns = (runsQuery.data?.runs ?? []).filter((candidate) =>
    candidate.run_type === visibleRunType || candidate.run_type === 'LEGACY'
  );
  const activeSummary = visibleRuns.find((candidate) => ACTIVE_RUN_STATES.has(candidate.status)) ?? null;
  const pinnedRun = pinnedRunId
    ? (runsQuery.data?.runs ?? []).find((candidate) => candidate.id === pinnedRunId)
    : null;
  const runId = pinnedRun && (pinnedRun.run_type === visibleRunType || pinnedRun.run_type === 'LEGACY')
    ? pinnedRun.id
    : activeSummary?.id ?? visibleRuns[0]?.id ?? null;
  const runQuery = useQuery({
    queryKey: ['autopilot-run', runId],
    queryFn: () => json<{ run: RunDetail }>(`/api/v1/autopilot-runs/${runId}`),
    enabled: Boolean(runId),
    refetchInterval: 2_500,
  });
  const jobsQuery = useQuery({
    queryKey: ['autopilot-recent-jobs'],
    queryFn: () => json<{ jobs: RecentJob[] }>('/api/jobs?take=100&skip=0'),
    refetchInterval: 10_000,
  });
  const run = runQuery.data?.run ?? null;
  const { events, connected } = useRunEvents(runId);

  const discoveredSearchNeedle = jobSearch.trim().toLocaleLowerCase('sv');
  const filteredDiscoveredJobs = useMemo(() => {
    const allDiscoveredJobs = jobsQuery.data?.jobs ?? [];
    if (!discoveredSearchNeedle) return allDiscoveredJobs;
    return allDiscoveredJobs.filter((job) =>
      `${job.title} ${job.company} ${job.location ?? ''} ${job.source ?? ''}`.toLocaleLowerCase('sv').includes(discoveredSearchNeedle)
    );
  }, [jobsQuery.data?.jobs, discoveredSearchNeedle]);
  const visibleDiscoveredJobs = filteredDiscoveredJobs.slice(0, visibleCount);
  const canLoadMoreDiscovered = visibleDiscoveredJobs.length < filteredDiscoveredJobs.length;

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, []);

  const refresh = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['autopilot-runs'] }),
      queryClient.invalidateQueries({ queryKey: ['autopilot-run'] }),
      queryClient.invalidateQueries({ queryKey: ['autopilot-recent-jobs'] }),
    ]);
  };

  const startMutation = useMutation({
    mutationFn: (jobIds?: string[]) => json<{ run: RunDetail }>('/api/v1/autopilot-runs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        runType: 'DISCOVERY',
        goal,
        instructions: instructions || undefined,
        durationMinutes: duration,
        jobIds,
      }),
    }),
    onSuccess: async (data) => {
      setPinnedRunId(data.run.id);
      setSelectedJobs(new Set());
      setTab('jobs');
      toast.success('Jobbsökningen startade');
      await refresh();
    },
    onError: (error) => toast.error(error.message),
  });

  const actionMutation = useMutation({
    mutationFn: (action: 'PAUSE' | 'RESUME' | 'CANCEL') => json<{ run: RunDetail }>(`/api/v1/autopilot-runs/${runId}/actions`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action }),
    }),
    onSuccess: async (data) => { toast.success(runStatus(data.run.status)); await refresh(); },
    onError: (error) => toast.error(error.message),
  });

  const addSelectedMutation = useMutation({
    mutationFn: async () => {
      const ids = [...selectedJobs];
      return json<{ run: RunDetail }>('/api/v1/commands', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ command: 'APPLY', payload: { jobIds: ids } }),
      });
    },
    onSuccess: async (data) => {
      setPinnedRunId(data.run.id);
      setSelectedJobs(new Set());
      setTab('applications');
      toast.success('Valda jobb ligger i en separat ansökningskö');
      await refresh();
    },
    onError: (error) => toast.error(error.message),
  });

  const applyTasks = useMemo(() => run?.applyRuns.flatMap((applyRun) => applyRun.tasks) ?? [], [run]);
  const evaluationByJob = useMemo(() => {
    const map = new Map<string, EvaluationTask[]>();
    for (const task of run?.evaluationTasks ?? []) map.set(task.job_id, [...(map.get(task.job_id) ?? []), task]);
    return map;
  }, [run]);
  const selectionRows = [...evaluationByJob.entries()].map(([jobId, tasks]) => ({
    jobId,
    job: tasks.find((task) => task.job)?.job ?? null,
    score: tasks.find((task) => task.kind === 'SCORE_JOB') ?? null,
    assessment: run?.assessments.find((assessment) => assessment.job_id === jobId && assessment.decision !== 'INVALIDATED') ?? null,
    strategy: tasks.find((task) => task.kind === 'BUILD_STRATEGY') ?? null,
    draft: tasks.find((task) => task.kind === 'DRAFT_APPLICATION') ?? null,
  }));
  const currentApplyTask = applyTasks.find((task) => ['PREPARING', 'BROWSER_RUNNING'].includes(task.status)) ?? null;
  const currentEvaluation = run?.evaluationTasks.find((task) => task.status === 'RUNNING') ?? null;
  const nextInQueue = run?.evaluationTasks.find((task) => ['QUEUED', 'RETRY_SCHEDULED'].includes(task.status))?.job
    ?? applyTasks.find((task) => ['QUEUED', 'RETRY_SCHEDULED'].includes(task.status))?.job
    ?? null;
  const currentJob = currentApplyTask?.job ?? currentEvaluation?.job ?? nextInQueue;
  const currentEvent = events.at(-1) ?? null;
  const queued = applyTasks.filter((task) => ['QUEUED', 'RETRY_SCHEDULED', 'PREPARING', 'BROWSER_RUNNING'].includes(task.status)).length
    + (run?.evaluationTasks.filter((task) => ['QUEUED', 'RETRY_SCHEDULED', 'RUNNING'].includes(task.status)).length ?? 0);
  const verified = applyTasks.filter((task) => task.status === 'SUBMITTED_VERIFIED').length;
  const blockers = applyTasks.filter((task) => task.status === 'BLOCKED_HUMAN').length;
  const unverified = applyTasks.filter((task) => task.status === 'SUBMIT_UNVERIFIED').length;
  const remainingLabel = !run?.deadline_at
    ? 'Ingen deadline'
    : now === null
      ? 'Beräknar…'
      : (() => {
          const ms = Math.max(0, new Date(run.deadline_at).getTime() - now);
          return ms === 0 ? 'Tiden är slut' : `${Math.floor(ms / 3_600_000)}t ${Math.floor((ms % 3_600_000) / 60_000)}m`;
        })();
  const latestStrategy = object(run?.strategy_json);
  const searchQueries = Array.isArray(latestStrategy.queries) ? latestStrategy.queries.filter((value): value is string => typeof value === 'string') : [];
  const isActive = Boolean(run && ACTIVE_RUN_STATES.has(run.status));
  const liveError = liveRunError(run);
return (
    <div className="mx-auto w-full max-w-[1440px] px-3 py-4 md:px-5 lg:px-6">
      <PageHeader
        className="mb-4"
        title="Autopilot"
        description={run?.goal ?? 'Sök, poängsätt och ansök i två tydligt separerade arbetsflöden.'}
        actions={
          <>
            {run?.status === 'RUNNING' && (
              <Button variant="outline" onClick={() => actionMutation.mutate('PAUSE')} disabled={actionMutation.isPending}>
                <Pause /> Pausa
              </Button>
            )}
            {run?.status === 'PAUSED' && (
              <Button onClick={() => actionMutation.mutate('RESUME')} disabled={actionMutation.isPending}>
                <Play /> Fortsätt
              </Button>
            )}
            {isActive && (
              <Button variant="destructive" onClick={() => actionMutation.mutate('CANCEL')} disabled={actionMutation.isPending}>
                <CircleStop /> Avsluta
              </Button>
            )}
            <Button variant="ghost" size="icon" aria-label="Uppdatera" title="Uppdatera" onClick={refresh}>
              <RefreshCw />
            </Button>
          </>
        }
      />

      {run?.paused_reason && (
        <Alert variant="warning" className="mb-4 p-3">
          <AlertTitle>Uppdraget behöver åtgärdas</AlertTitle>
          <AlertDescription>{run.paused_reason}</AlertDescription>
        </Alert>
      )}

      {isActive && liveError && (
        <Alert variant="destructive" className="mb-4 p-3">
          <AlertTitle>{liveError.title}</AlertTitle>
          <AlertDescription>{liveError.message}</AlertDescription>
        </Alert>
      )}

      {!run && !runsQuery.isLoading && (
        <Alert variant="info" className="mb-4 p-3">
          <AlertTitle>Inget aktivt uppdrag</AlertTitle>
          <AlertDescription>
              Starta ett jobbflöde för att hitta och poängsätta jobb. Du väljer sedan vilka som ska flyttas till den separata ansökningskön.
          </AlertDescription>
        </Alert>
      )}

      <Card size="sm" className="mb-4 py-0">
        <CardContent className="px-3 py-2">
          <section aria-label="Uppdragsstatus" className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
            {[
              { label: 'Återstående', value: remainingLabel, icon: Clock3 },
              { label: 'Kostnad', value: `$${Number(run?.spent_usd ?? 0).toFixed(3)} / $${Number(run?.budget_usd ?? 0.01).toFixed(3)}`, icon: WalletCards },
              { label: 'Kö', value: String(queued), icon: ListChecks },
              { label: 'Aktuellt jobb', value: currentJob ? currentJob.title : 'Inget aktivt', icon: Bot },
              { label: 'Verifierade', value: String(verified), icon: ShieldCheck },
              { label: 'Blockers', value: `${blockers} · ${unverified} osäkra`, icon: AlertTriangle },
            ].map(({ label, value, icon: Icon }) => (
              <div key={label} className="flex min-w-0 flex-col gap-1 rounded-lg border bg-background px-2.5 py-2">
                <p className="flex items-center gap-1 text-[11px] text-muted-foreground">
                  <Icon className="size-3" />
                  {label}
                </p>
                <p className="line-clamp-2 text-sm font-semibold leading-snug">{value}</p>
              </div>
            ))}
          </section>
        </CardContent>
      </Card>

      <Tabs value={tab} onValueChange={setTab} className="gap-3">
        <TabsList variant="line" className="w-full justify-start">
          <TabsTrigger value="jobs"><Search className="size-4" /> Jobbflöde</TabsTrigger>
          <TabsTrigger value="applications"><FileCheck2 className="size-4" /> Ansökningskö</TabsTrigger>
        </TabsList>

        <TabsContent value="jobs" className="space-y-3">
          <Alert variant="info" className="p-3">
            <AlertTitle>Jobb läggs till automatiskt</AlertTitle>
            <AlertDescription>
              Agenten hämtar och poängsätter jobb utifrån din verifierade profil. Inga ansökningar skapas i detta flöde. Vill du ändra roller, platser eller annan strategi? Gå till{' '}
              <a href="/profile" className="font-semibold underline">Profil</a>.
            </AlertDescription>
          </Alert>

          <div className="grid items-start gap-3 lg:grid-cols-[minmax(0,1.2fr)_minmax(20rem,1fr)]">
            <Card size="sm">
              <CardHeader className="pb-2">
                <CardTitle>Nytt uppdrag</CardTitle>
                <CardDescription>
                  Nexus söker och rangordnar i bakgrunden till deadline eller budgettak.
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-3">
                <label className="block space-y-1 text-sm font-medium">
                  Mål
                  <Input value={goal} onChange={(event) => setGoal(event.target.value)} disabled={isActive} />
                </label>
                <label className="block space-y-1 text-sm font-medium">
                  Extra instruktion, valfri
                  <Textarea
                    value={instructions}
                    onChange={(event) => setInstructions(event.target.value)}
                    disabled={isActive}
                    rows={2}
                    className="min-h-12"
                    placeholder="Exempel: prioritera butikschef och kundservice i Stockholm denna körning."
                  />
                </label>
                <div>
                  <p className="mb-2 text-sm font-medium">
                    Körtid <span className="font-normal text-muted-foreground">— välj 1 min för en snabb testkörning</span>
                  </p>
                  <div className="grid grid-cols-5 overflow-hidden rounded-lg border border-border">
                    {DURATION_OPTIONS.map((option) => (
                      <button
                        key={option.value}
                        type="button"
                        onClick={() => setDuration(option.value)}
                        disabled={isActive}
                        className={cn(
                          'h-8 border-r border-border px-2 text-xs font-medium transition-colors last:border-r-0',
                          duration === option.value ? 'bg-primary text-primary-foreground' : 'bg-background hover:bg-muted'
                        )}
                      >
                        {option.label}
                      </button>
                    ))}
                  </div>
                </div>
                <Button onClick={() => startMutation.mutate(undefined)} disabled={isActive || startMutation.isPending || !goal.trim()}>
                  {startMutation.isPending ? <Loader2 className="animate-spin" /> : <Play />} Starta jobbflöde
                </Button>
                {isActive && <p className="text-xs text-muted-foreground">Stoppa det pågående uppdraget om du vill starta ett nytt.</p>}
              </CardContent>
            </Card>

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
                    {searchQueries.slice(0, 4).map((query, index) => (
                      <li key={`${query}:${index}`} className="flex gap-3 px-3 py-2 text-sm">
                        <span className="w-5 shrink-0 font-mono text-xs text-muted-foreground">{String(index + 1).padStart(2, '0')}</span>
                        <span className="text-foreground">{query}</span>
                      </li>
                    ))}
                  </ol>
                ) : (
                  <p className="rounded-lg border border-border py-6 text-center text-sm text-muted-foreground">Strategin skapas när uppdraget startar.</p>
                )}
              </CardContent>
            </Card>
          </div>

          <Card size="sm">
            <CardHeader className="pb-2 flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
              <div>
                <CardTitle>Hittade jobb</CardTitle>
                <CardDescription>
                  Markera de du vill prioritera och klicka på <span className="font-medium text-foreground">Lägg i uppdrag</span>.
                </CardDescription>
              </div>
              <div className="flex flex-col gap-2 sm:flex-row">
                <label className="relative min-w-56">
                  <span className="sr-only">Sök bland hittade jobb</span>
                  <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
                  <Input value={jobSearch} onChange={(event) => setJobSearch(event.target.value)} placeholder="Sök roll, företag eller plats" className="pl-9" />
                </label>
                <Button variant="outline" disabled={!selectedJobs.size || addSelectedMutation.isPending} onClick={() => addSelectedMutation.mutate()}>
                  {addSelectedMutation.isPending ? <Loader2 className="animate-spin" /> : <Plus />} Lägg i uppdrag ({selectedJobs.size})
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
                    <TableHead>Matchning</TableHead>
                    <TableHead>Status</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {!jobsQuery.isLoading && visibleDiscoveredJobs.length === 0 && (
                    <TableRow>
                      <TableCell colSpan={6} className="py-10 text-center text-muted-foreground">
                        {discoveredSearchNeedle ? 'Inga jobb matchar sökningen.' : 'Inga jobb ännu. Starta ett uppdrag för att agenten ska börja leta.'}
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
                            onChange={() => setSelectedJobs((current) => { const next = new Set(current); if (next.has(job.id)) next.delete(job.id); else next.add(job.id); return next; })}
                            className="size-4 accent-[var(--brand)]"
                          />
                        </TableCell>
                        <TableCell>
                          <p className="font-medium">{job.title}</p>
                          <p className="text-xs text-muted-foreground">{job.company}</p>
                        </TableCell>
                        <TableCell className="text-muted-foreground">{job.location ?? '—'}</TableCell>
                        <TableCell className="text-muted-foreground">{job.source ?? 'Tidigare'}</TableCell>
                        <TableCell className="font-mono">{job.score == null ? '—' : Math.round(job.score * 100)}</TableCell>
                        <TableCell>
                          <StatusPill status={job.status} label={taskStatus(job.status)} />
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </CardContent>
            <CardFooter className="flex flex-wrap items-center justify-between gap-3">
              <p className="text-sm text-muted-foreground">Visar {visibleDiscoveredJobs.length} av {filteredDiscoveredJobs.length} hittade jobb{jobsQuery.isFetching ? ' · uppdaterar…' : ''}.</p>
              {canLoadMoreDiscovered && (
                <Button variant="outline" size="sm" onClick={() => setVisibleCount((current) => current + 30)}>Visa fler</Button>
              )}
            </CardFooter>
          </Card>
          <Card size="sm">
            <CardHeader className="pb-2">
              <CardTitle>Kvalitetsurval</CardTitle>
              <CardDescription>
                Förklarbar bedömning mot verifierad onboarding och profil
                {run?.profileSnapshots.at(-1)?.version ? ` · profilversion ${run.profileSnapshots.at(-1)?.version}` : ''}.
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
                      ? result.hard_conflicts.filter((value): value is string => typeof value === 'string')
                      : [];
                    const reasoning = typeof result.reasoning === 'string' ? result.reasoning : '';
                    return (
                      <TableRow key={row.jobId}>
                        <TableCell>
                          <p className="font-medium">{row.job?.title ?? row.jobId}</p>
                          <p className="text-xs text-muted-foreground">{row.job?.company ?? 'Okänt företag'}</p>
                        </TableCell>
                        <TableCell className="text-muted-foreground">{row.job?.source ?? '—'}</TableCell>
                        <TableCell className="font-mono font-medium">{row.job?.score == null ? percentage(result.score) : Math.round(row.job.score * 100)}</TableCell>
                        <TableCell className="font-mono">{percentage(result.quality_score)}</TableCell>
                        <TableCell className="font-mono">{percentage(result.confidence)}</TableCell>
                        <TableCell>{typeof result.legitimacy_risk === 'string' ? result.legitimacy_risk : '—'}</TableCell>
                        <TableCell>
                          <StatusPill
                            status={row.assessment?.decision ?? row.score?.phase ?? row.score?.status ?? 'QUEUED'}
                            label={row.assessment?.decision === 'SHORTLISTED'
                              ? 'På shortlist'
                              : taskStatus(row.assessment?.decision ?? row.score?.phase ?? row.score?.status ?? 'QUEUED')}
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
                  {!selectionRows.length && (
                    <TableRow>
                      <TableCell colSpan={8} className="py-10 text-center text-muted-foreground">Inget urval ännu. Starta ett jobbflöde ovan.</TableCell>
                    </TableRow>
                  )}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="applications" className="space-y-3">
          <div className="grid items-start gap-3 xl:grid-cols-[minmax(0,1.35fr)_minmax(20rem,0.65fr)]">
            <Card size="sm">
              <CardHeader className="pb-2 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                <div>
                  <CardTitle>Operativ visualisering</CardTitle>
                  <CardDescription>Direkt från uppdragets worker-events.</CardDescription>
                </div>
                <span className={cn('inline-flex items-center gap-1.5 text-xs', connected ? 'text-emerald-700' : 'text-muted-foreground')}>
                  <span className={cn('size-2 rounded-full', connected ? 'bg-emerald-500' : 'bg-muted-foreground')} />
                  {connected ? 'Live' : runId ? 'Återansluter' : 'Ingen körning'}
                </span>
              </CardHeader>
              <CardContent className="space-y-3">
                <div className="grid gap-px overflow-hidden rounded-lg border border-border bg-border sm:grid-cols-4">
                  <div className="bg-background p-2.5">
                    <p className="text-[11px] text-muted-foreground">Fas</p>
                    <p className="mt-1 text-sm font-medium">{currentApplyTask?.phase ?? currentEvaluation?.phase ?? run?.status ?? 'Idle'}</p>
                  </div>
                  <div className="bg-background p-2.5">
                    <p className="text-[11px] text-muted-foreground">Motor</p>
                    <p className="mt-1 text-sm font-medium">{currentEvent ? eventEngine(currentEvent) ?? 'Autopilot' : '—'}</p>
                  </div>
                  <div className="bg-background p-2.5">
                    <p className="text-[11px] text-muted-foreground">Sida</p>
                    <p className="mt-1 truncate text-sm font-medium" title={currentJob?.apply_target ?? currentJob?.url}>
                      {currentJob ? (() => { try { return new URL(currentJob.apply_target || currentJob.url).hostname; } catch { return 'Ansökningssida'; } })() : '—'}
                    </p>
                  </div>
                  <div className="bg-background p-2.5">
                    <p className="text-[11px] text-muted-foreground">Nästa steg</p>
                    <p className="mt-1 text-sm font-medium">{currentApplyTask ? 'Slutför och verifiera' : currentEvaluation ? 'Fortsätt urvalet' : queued ? 'Ta nästa i kön' : 'Invänta uppdrag'}</p>
                  </div>
                </div>
                <ol className="max-h-[420px] overflow-y-auto rounded-lg border border-border">
                  {[...events].reverse().map((event) => {
                    const message = eventText(event);
                    const engine = eventEngine(event);
                    return (
                      <li key={event.id} className="grid grid-cols-[4.5rem_minmax(0,1fr)] gap-3 border-b border-border px-3 py-3 last:border-b-0 sm:grid-cols-[5rem_7rem_minmax(0,1fr)]">
                        <time className="font-mono text-xs text-muted-foreground">{formatTime(event.occurred_at)}</time>
                        <span className="hidden text-xs text-muted-foreground sm:block">{engine ?? event.source ?? 'System'}</span>
                        <div className="min-w-0">
                          <p className="text-sm font-medium">{message.title}</p>
                          {message.detail && <p className="mt-0.5 break-words text-xs leading-5 text-muted-foreground">{message.detail}</p>}
                        </div>
                      </li>
                    );
                  })}
                  {!events.length && (
                    <li className="px-4 py-12 text-center text-sm text-muted-foreground">{runId ? 'Väntar på första worker-eventet…' : 'Starta ett uppdrag för att se den riktiga arbetsloggen.'}</li>
                  )}
                </ol>
              </CardContent>
            </Card>

            <Card size="sm">
              <CardHeader className="pb-2">
                <CardTitle>Arbetskö</CardTitle>
                <CardDescription>Ett blockerat jobb stoppar aldrig resten av uppdraget.</CardDescription>
              </CardHeader>
              <CardContent>
                <ol className="divide-y divide-border rounded-lg border border-border">
                  {applyTasks.map((task, index) => (
                    <li key={task.id} className="grid grid-cols-[2rem_minmax(0,1fr)] gap-2 px-3 py-2.5">
                      <span className="font-mono text-xs text-muted-foreground">{String(index + 1).padStart(2, '0')}</span>
                      <div className="min-w-0">
                        <p className="truncate text-sm font-medium">{task.job?.title ?? task.job_id}</p>
                        <div className="mt-1 flex flex-wrap items-center gap-2">
                          <StatusPill status={task.status} label={taskStatus(task.status)} />
                          <span className="text-xs text-muted-foreground">{task.provider ?? 'Generic'} · försök {task.attempt_count}/3</span>
                        </div>
                        {task.last_error && <p className="mt-1 line-clamp-2 text-xs text-muted-foreground">{task.last_error}</p>}
                      </div>
                    </li>
                  ))}
                  {!applyTasks.length && (
                    <li className="py-10 text-center text-sm text-muted-foreground">Browserkön är tom.</li>
                  )}
                </ol>
              </CardContent>
            </Card>
          </div>
          <Card size="sm">
            <CardHeader className="pb-2">
              <CardTitle>Resultat per jobb</CardTitle>
              <CardDescription>Endast portal- eller arbetsgivarbekräftade submits räknas som verifierade.</CardDescription>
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
                  {applyTasks.filter((task) => !ACTIVE_TASK_STATES.has(task.status)).map((task) => (
                    <TableRow key={task.id}>
                      <TableCell>
                        <p className="font-medium">{task.job?.title ?? task.job_id}</p>
                        <p className="text-xs text-muted-foreground">{task.job?.company ?? 'Okänt företag'}</p>
                      </TableCell>
                      <TableCell className="text-muted-foreground">{task.provider ?? 'Generic'}</TableCell>
                      <TableCell>
                        <StatusPill status={task.status} label={taskStatus(task.status)} />
                      </TableCell>
                      <TableCell className="font-mono">{task.attempt_count}</TableCell>
                      <TableCell className="text-right">
                        <Button size="sm" variant="outline" onClick={() => setReportJobId(task.job_id)}>Öppna <ArrowUpRight /></Button>
                      </TableCell>
                    </TableRow>
                  ))}
                  {!applyTasks.some((task) => !ACTIVE_TASK_STATES.has(task.status)) && (
                    <TableRow>
                      <TableCell colSpan={5} className="py-10 text-center text-muted-foreground">Inga slutresultat ännu.</TableCell>
                    </TableRow>
                  )}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>

      <JobReportDialog jobId={reportJobId} open={Boolean(reportJobId)} onOpenChange={(open) => { if (!open) setReportJobId(null); }} />
    </div>
  );
}
