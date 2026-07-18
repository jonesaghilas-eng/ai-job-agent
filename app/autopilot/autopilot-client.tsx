'use client';

import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  ArrowUpRight,
  Bot,
  CircleStop,
  Clock3,
  Cpu,
  FileCheck2,
  Info,
  ListChecks,
  Loader2,
  Pause,
  PauseCircle,
  Play,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  WalletCards,
} from 'lucide-react';
import { toast } from 'sonner';
import { JobReportDialog } from '@/components/autopilot/job-report-dialog';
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

function statusTone(status: string): string {
  if (status === 'SUBMITTED_VERIFIED' || status === 'COMPLETED') return 'border-emerald-200 bg-emerald-50 text-emerald-800';
  if (status === 'SUBMIT_UNVERIFIED' || status === 'RETRY_SCHEDULED' || status === 'PAUSED') return 'border-amber-200 bg-amber-50 text-amber-800';
  if (status === 'FAILED' || status === 'FAILED_SYSTEM' || status === 'BLOCKED_HUMAN') return 'border-red-200 bg-red-50 text-red-800';
  if (status === 'BROWSER_RUNNING' || status === 'RUNNING' || status === 'PREPARING') return 'border-sky-200 bg-sky-50 text-sky-800';
  if (status === 'FETCHED' || status === 'SCORED') return 'border-slate-200 bg-slate-50 text-slate-700';
  return 'border-border bg-muted/50 text-muted-foreground';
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
  const [tab, setTab] = useState('discover');
  const [goal, setGoal] = useState('Hitta och slutför relevanta jobbansökningar');
  const [instructions, setInstructions] = useState('');
  const [duration, setDuration] = useState(60);
  const [selectedJobs, setSelectedJobs] = useState<Set<string>>(new Set());
  const [reportJobId, setReportJobId] = useState<string | null>(null);
  const [jobSearch, setJobSearch] = useState('');
  const [visibleCount, setVisibleCount] = useState(30);
  const [now, setNow] = useState<number | null>(null);

  const runsQuery = useQuery({
    queryKey: ['autopilot-runs'],
    queryFn: () => json<{ runs: RunRow[] }>('/api/v1/autopilot-runs'),
    refetchInterval: 4_000,
  });
  const activeSummary = runsQuery.data?.runs.find((run) => ACTIVE_RUN_STATES.has(run.status)) ?? null;
  const runId = pinnedRunId ?? activeSummary?.id ?? runsQuery.data?.runs[0]?.id ?? null;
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
      body: JSON.stringify({ goal, instructions: instructions || undefined, durationMinutes: duration, jobIds }),
    }),
    onSuccess: async (data) => {
      setPinnedRunId(data.run.id);
      setSelectedJobs(new Set());
      setTab('execution');
      toast.success('Autopilotuppdraget startade');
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
      if (!run || !ACTIVE_RUN_STATES.has(run.status)) return startMutation.mutateAsync(ids);
      return json<{ run: RunDetail }>('/api/v1/commands', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ command: 'APPLY', payload: { jobIds: ids } }),
      });
    },
    onSuccess: async () => { setSelectedJobs(new Set()); setTab('selection'); toast.success('Valda jobb ligger först i uppdragets kö'); await refresh(); },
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
    <div className="mx-auto w-full max-w-[1600px] px-4 py-5 md:px-6 lg:px-8">
      <PageHeader
        title="Autopilot"
        description={run?.goal ?? 'Ett sammanhängande uppdrag från jobbsökning till verifierad ansökan.'}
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
        <div className="mb-6 flex gap-3 rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-800">
          <PauseCircle className="mt-0.5 size-5 shrink-0" />
          <div>
            <p className="font-semibold">Uppdraget behöver åtgärdas</p>
            <p className="mt-0.5">{run.paused_reason}</p>
          </div>
        </div>
      )}

      {isActive && liveError && (
        <div className="mb-6 flex gap-3 rounded-lg border border-rose-200 bg-rose-50 p-4 text-sm text-rose-800">
          <AlertTriangle className="mt-0.5 size-5 shrink-0" />
          <div>
            <p className="font-semibold">{liveError.title}</p>
            <p className="mt-0.5">{liveError.message}</p>
          </div>
        </div>
      )}

      {!run && !runsQuery.isLoading && (
        <div className="mb-6 flex gap-3 rounded-lg border border-sky-200 bg-sky-50 p-4 text-sm text-sky-800">
          <Info className="mt-0.5 size-5 shrink-0" />
          <div>
            <p className="font-semibold">Inget aktivt uppdrag</p>
            <p className="mt-0.5">
              Fyll i målet nedan och klicka på <span className="font-semibold">Starta Autopilot</span> så söker agenten automatiskt efter jobb, poängsätter dem och förbereder ansökningar åt dig.
            </p>
          </div>
        </div>
      )}

      <Card className="mb-6">
        <CardContent className="p-0">
          <section aria-label="Uppdragsstatus" className="grid divide-x divide-border border-y border-border sm:grid-cols-2 lg:grid-cols-6">
            {[
              { label: 'Återstående', value: remainingLabel, icon: Clock3 },
              { label: 'Kostnad', value: `$${Number(run?.spent_usd ?? 0).toFixed(3)} / $${Number(run?.budget_usd ?? 0.15).toFixed(2)}`, icon: WalletCards },
              { label: 'Kö', value: String(queued), icon: ListChecks },
              { label: 'Aktuellt jobb', value: currentJob ? currentJob.title : 'Inget aktivt', icon: Bot },
              { label: 'Verifierade', value: String(verified), icon: ShieldCheck },
              { label: 'Blockers', value: `${blockers} · ${unverified} osäkra`, icon: AlertTriangle },
            ].map(({ label, value, icon: Icon }) => (
              <div key={label} className="flex min-h-[5.5rem] flex-col gap-1 px-4 py-4 first:rounded-l-xl last:rounded-r-xl">
                <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  <Icon className="size-3.5" />
                  {label}
                </p>
                <p className="line-clamp-2 text-sm font-semibold">{value}</p>
              </div>
            ))}
          </section>
        </CardContent>
      </Card>

      <Tabs value={tab} onValueChange={setTab} className="gap-5">
        <TabsList variant="line" className="w-full justify-start">
          <TabsTrigger value="discover"><Search className="size-4" /> Upptäck</TabsTrigger>
          <TabsTrigger value="selection"><ListChecks className="size-4" /> Urval</TabsTrigger>
          <TabsTrigger value="execution"><Cpu className="size-4" /> Körning</TabsTrigger>
          <TabsTrigger value="results"><FileCheck2 className="size-4" /> Resultat</TabsTrigger>
        </TabsList>

        <TabsContent value="discover" className="space-y-6">
          <div className="flex gap-3 rounded-lg border border-sky-200 bg-sky-50 p-4 text-sm text-sky-800">
            <Info className="mt-0.5 size-5 shrink-0" />
            <div>
              <p className="font-semibold">Jobb läggs till automatiskt</p>
              <p className="mt-0.5 text-sky-900/80">
                Agenten söker löpande på svenska jobbsajter utifrån din profil och strategi. Du behöver inte lägga till jobb för hand här. Vill du ändra roller, platser eller annan strategi? Gå till{' '}
                <a href="/profile" className="font-semibold underline">Profil</a>.
              </p>
            </div>
          </div>

          <div className="grid gap-6 lg:grid-cols-[minmax(0,1.2fr)_minmax(20rem,1fr)]">
            <Card>
              <CardHeader>
                <CardTitle>Nytt uppdrag</CardTitle>
                <CardDescription>
                  Nexus fortsätter i bakgrunden till deadline, dagsgräns eller budgettak. När uppdraget startar söker agenten automatiskt efter passande jobb.
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                <label className="block space-y-1.5 text-sm font-medium">
                  Mål
                  <Input value={goal} onChange={(event) => setGoal(event.target.value)} disabled={isActive} />
                </label>
                <label className="block space-y-1.5 text-sm font-medium">
                  Extra instruktion, valfri
                  <Textarea
                    value={instructions}
                    onChange={(event) => setInstructions(event.target.value)}
                    disabled={isActive}
                    rows={4}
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
                          'h-10 border-r border-border px-2 text-xs font-medium transition-colors last:border-r-0',
                          duration === option.value ? 'bg-primary text-primary-foreground' : 'bg-background hover:bg-muted'
                        )}
                      >
                        {option.label}
                      </button>
                    ))}
                  </div>
                </div>
                <Button size="lg" onClick={() => startMutation.mutate(undefined)} disabled={isActive || startMutation.isPending || !goal.trim()}>
                  {startMutation.isPending ? <Loader2 className="animate-spin" /> : <Play />} Starta Autopilot
                </Button>
                {isActive && <p className="text-xs text-muted-foreground">Stoppa det pågående uppdraget om du vill starta ett nytt.</p>}
              </CardContent>
            </Card>

            <Card>
              <CardHeader className="flex flex-col gap-1 sm:flex-row sm:items-start sm:justify-between">
                <div>
                  <CardTitle>Sökstrategi</CardTitle>
                  <CardDescription>Kompilerad från CV, onboarding, profilfakta och uppdragsinstruktionen.</CardDescription>
                </div>
                {Boolean(run?.strategy_json) && <Badge variant="secondary">Versionerad</Badge>}
              </CardHeader>
              <CardContent>
                {searchQueries.length ? (
                  <ol className="divide-y divide-border rounded-lg border border-border">
                    {searchQueries.slice(0, 14).map((query, index) => (
                      <li key={`${query}:${index}`} className="flex gap-3 px-3 py-2.5 text-sm">
                        <span className="w-5 shrink-0 font-mono text-xs text-muted-foreground">{String(index + 1).padStart(2, '0')}</span>
                        <span className="text-foreground">{query}</span>
                      </li>
                    ))}
                  </ol>
                ) : (
                  <p className="rounded-lg border border-border py-8 text-center text-sm text-muted-foreground">Strategin skapas när uppdraget startar.</p>
                )}
              </CardContent>
            </Card>
          </div>

          <Card>
            <CardHeader className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
              <div>
                <CardTitle>Hittade jobb</CardTitle>
                <CardDescription>
                  Här visas jobb som agenten redan hittat. Markera de du vill prioritera och klicka på <span className="font-medium text-foreground">Lägg i uppdrag</span>. Nya jobb hämtas automatiskt medan ett uppdrag är igång.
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
              <Table>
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
                          <Badge variant="outline" className={statusTone(job.status)}>{taskStatus(job.status)}</Badge>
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
        </TabsContent>

        <TabsContent value="selection" className="space-y-4">
          <Card>
            <CardHeader>
              <CardTitle>Kvalitetsurval</CardTitle>
              <CardDescription>Åtta kandidater per modell-anrop, med separat matchning, kvalitet, säkerhet och legitimetsrisk.</CardDescription>
            </CardHeader>
            <CardContent className="p-0">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Roll</TableHead>
                    <TableHead>Källa</TableHead>
                    <TableHead>Match</TableHead>
                    <TableHead>Kvalitet</TableHead>
                    <TableHead>Säkerhet</TableHead>
                    <TableHead>Risk</TableHead>
                    <TableHead>Beslut</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {selectionRows.map((row) => {
                    const result = object(row.score?.result);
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
                          <Badge variant="outline" className={statusTone(row.score?.status ?? 'QUEUED')}>
                            {row.strategy ? 'Vald för ansökan' : taskStatus(row.score?.phase ?? row.score?.status ?? 'QUEUED')}
                          </Badge>
                        </TableCell>
                      </TableRow>
                    );
                  })}
                  {!selectionRows.length && (
                    <TableRow>
                      <TableCell colSpan={7} className="py-10 text-center text-muted-foreground">Inget urval ännu. Starta ett uppdrag under Upptäck.</TableCell>
                    </TableRow>
                  )}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="execution" className="space-y-4">
          <div className="grid gap-6 xl:grid-cols-[minmax(0,1.35fr)_minmax(20rem,0.65fr)]">
            <Card>
              <CardHeader className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
                <div>
                  <CardTitle>Operativ visualisering</CardTitle>
                  <CardDescription>Direkt från uppdragets worker-events.</CardDescription>
                </div>
                <span className={cn('inline-flex items-center gap-1.5 text-xs', connected ? 'text-emerald-700' : 'text-muted-foreground')}>
                  <span className={cn('size-2 rounded-full', connected ? 'bg-emerald-500' : 'bg-muted-foreground')} />
                  {connected ? 'Live' : runId ? 'Återansluter' : 'Ingen körning'}
                </span>
              </CardHeader>
              <CardContent className="space-y-4">
                <div className="grid gap-px overflow-hidden rounded-lg border border-border bg-border sm:grid-cols-4">
                  <div className="bg-background p-3">
                    <p className="text-xs text-muted-foreground">Fas</p>
                    <p className="mt-1 text-sm font-medium">{currentApplyTask?.phase ?? currentEvaluation?.phase ?? run?.status ?? 'Idle'}</p>
                  </div>
                  <div className="bg-background p-3">
                    <p className="text-xs text-muted-foreground">Motor</p>
                    <p className="mt-1 text-sm font-medium">{currentEvent ? eventEngine(currentEvent) ?? 'Autopilot' : '—'}</p>
                  </div>
                  <div className="bg-background p-3">
                    <p className="text-xs text-muted-foreground">Sida</p>
                    <p className="mt-1 truncate text-sm font-medium" title={currentJob?.apply_target ?? currentJob?.url}>
                      {currentJob ? (() => { try { return new URL(currentJob.apply_target || currentJob.url).hostname; } catch { return 'Ansökningssida'; } })() : '—'}
                    </p>
                  </div>
                  <div className="bg-background p-3">
                    <p className="text-xs text-muted-foreground">Nästa steg</p>
                    <p className="mt-1 text-sm font-medium">{currentApplyTask ? 'Slutför och verifiera' : currentEvaluation ? 'Fortsätt urvalet' : queued ? 'Ta nästa i kön' : 'Invänta uppdrag'}</p>
                  </div>
                </div>
                <ol className="max-h-[620px] overflow-y-auto rounded-lg border border-border">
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

            <Card>
              <CardHeader>
                <CardTitle>Arbetskö</CardTitle>
                <CardDescription>Ett blockerat jobb stoppar aldrig resten av uppdraget.</CardDescription>
              </CardHeader>
              <CardContent>
                <ol className="divide-y divide-border rounded-lg border border-border">
                  {applyTasks.map((task, index) => (
                    <li key={task.id} className="grid grid-cols-[2rem_minmax(0,1fr)] gap-2 px-3 py-3">
                      <span className="font-mono text-xs text-muted-foreground">{String(index + 1).padStart(2, '0')}</span>
                      <div className="min-w-0">
                        <p className="truncate text-sm font-medium">{task.job?.title ?? task.job_id}</p>
                        <div className="mt-1 flex flex-wrap items-center gap-2">
                          <Badge variant="outline" className={statusTone(task.status)}>{taskStatus(task.status)}</Badge>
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
        </TabsContent>

        <TabsContent value="results" className="space-y-4">
          <Card>
            <CardHeader>
              <CardTitle>Resultat per jobb</CardTitle>
              <CardDescription>Endast portal- eller arbetsgivarbekräftade submits räknas som verifierade.</CardDescription>
            </CardHeader>
            <CardContent className="p-0">
              <Table>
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
                        <Badge variant="outline" className={statusTone(task.status)}>{taskStatus(task.status)}</Badge>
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
