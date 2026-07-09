'use client';

import { useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useQueryClient } from '@tanstack/react-query';
import {
  Activity, Search, Gauge, ListOrdered, PenLine, Globe, Check, Clock, AlertTriangle, CheckCircle2, MousePointerClick,
  FileText, ShieldAlert, ExternalLink, Loader2, Radio, Route, ClipboardList, CircleDot, ArrowRight, RotateCcw,
} from 'lucide-react';

interface FeedItem {
  id: string;
  type: string;
  source: string | null;
  at: string;
  title: string | null;
  company: string | null;
  payload?: unknown;
}
interface ActivityData {
  success: boolean;
  activeRun: { phase: string | null; note: string | null; fetched: number; scored: number; ranked: number; startedAt: string } | null;
  worker?: {
    queued: number;
    active: number;
    busy?: boolean;
    waiting: number;
    failed: number;
    tasks?: {
      queued: number;
      running: number;
      retrying: number;
      blocked: number;
      unverified: number;
      verified: number;
      failed: number;
    };
    currentTask?: {
      id: string;
      status: string;
      phase: string | null;
      provider: string | null;
      attemptCount: number;
      updatedAt: string;
      job: { id: string; title: string; company: string; status: string } | null;
    } | null;
  };
  feed: FeedItem[];
}
interface Waitpoint {
  id: string;
  job_key: string;
  kind: string;
  prompt: unknown;
  created_at: string;
  job?: { id: string; title: string; company: string; status: string; apply_target?: string | null; url?: string | null } | null;
}
interface WaitpointPrompt {
  summary?: string;
  applyUrl?: string | null;
  liveViewUrl?: string | null;
  provider?: string | null;
  missing?: Array<{ label?: string; reason?: string; required?: boolean }>;
}

// Human-readable Swedish label + icon per event type.
const EVENT: Record<string, { label: string; Icon: typeof Activity }> = {
  OBSERVED: { label: 'Hittade jobb', Icon: Search },
  SCORED: { label: 'Poängsatte', Icon: Gauge },
  RANKED: { label: 'Rankade', Icon: ListOrdered },
  STRATEGY_SET: { label: 'La en strategi', Icon: PenLine },
  DRAFTED: { label: 'Skrev personligt brev', Icon: PenLine },
  CRITIQUED: { label: 'Granskade brevet', Icon: Check },
  QUEUED: { label: 'Köade för webb-agenten', Icon: Globe },
  SUBMITTED: { label: 'Skickade ansökan', Icon: CheckCircle2 },
  REJECTED: { label: 'Avböjde', Icon: AlertTriangle },
  OUTCOME_RECORDED: { label: 'Loggade utfall', Icon: Check },
  ERROR: { label: 'Fel', Icon: AlertTriangle },
  WAITPOINT_CREATED: { label: 'Hård blocker skapad', Icon: Clock },
  WAITPOINT_RESOLVED: { label: 'Du godkände', Icon: Check },
  WAITPOINT_EXPIRED: { label: 'Bekräftelse löpte ut', Icon: Clock },
  WORKER_STEP: { label: 'Webb-agenten', Icon: MousePointerClick },
};

const SOURCING_EVENTS = new Set(['OBSERVED', 'SCORED', 'RANKED', 'STRATEGY_SET', 'DRAFTED', 'CRITIQUED']);
const APPLY_EVENTS = new Set(['QUEUED', 'WORKER_STEP', 'WAITPOINT_CREATED', 'WAITPOINT_RESOLVED', 'WAITPOINT_EXPIRED', 'SUBMITTED', 'ERROR']);

const PHASE: Record<string, string> = {
  FETCH: 'Söker jobb',
  SCORE: 'Poängsätter mot ditt CV',
  RANK: 'Rankar de bästa',
  GENERATE: 'Skriver ansökningar',
};

function relTime(iso: string): string {
  const s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  if (s < 60) return `${s}s sedan`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m sedan`;
  return `${Math.round(m / 60)}h sedan`;
}

/**
 * Live window into what the agent + web-worker are doing — search phase (with live
 * counts) and every per-job step (scored, drafted, queued, confirmed, submitted).
 * Polls /api/activity briskly only while a worker is actively holding a task,
 * then backs off. This keeps the visualizer live without continuously exporting
 * the event stream from Supabase while a queue is merely waiting.
 */
export function LiveActivity({ className = '' }: { className?: string }) {
  const queryClient = useQueryClient();
  const [resolving, setResolving] = useState<string | null>(null);
  const [showDetails, setShowDetails] = useState(false);
  // Adaptive polling to avoid hammering the DB (Supabase flagged extreme usage from
  // a constant 2s poll running on every open tab). Poll briskly ONLY while there's
  // live work; back off to 30s when idle; and never poll while the tab is hidden
  // (refetchIntervalInBackground: false). Idle load drops ~15x.
  const { data, isLoading } = useQuery<ActivityData>({
    queryKey: ['activity'],
    queryFn: () => fetch('/api/activity').then((r) => r.json()),
    refetchIntervalInBackground: false,
    refetchInterval: (query) => {
      const d = query.state.data;
      const busy = !!d?.activeRun || d?.worker?.busy === true || (d?.worker?.tasks?.running ?? 0) > 0;
      return busy ? 5000 : 60000;
    },
  });
  const { data: waitpointData } = useQuery<{ waitpoints: Waitpoint[] }>({
    queryKey: ['waitpoints'],
    queryFn: () => fetch('/api/waitpoints').then((r) => r.json()),
    refetchIntervalInBackground: false,
    refetchInterval: (query) => ((query.state.data?.waitpoints?.length ?? 0) > 0 ? 10000 : 30000),
  });
  const { data: worklist } = useQuery<{
    running: WorkItem[]; waiting: WorkItem[]; blocked: WorkItem[]; finished: WorkItem[];
  }>({
    queryKey: ['worklist'],
    queryFn: () => fetch('/api/apply/worklist').then((r) => r.json()),
    refetchIntervalInBackground: false,
    refetchInterval: (query) => ((query.state.data?.running?.length ?? 0) > 0 ? 8000 : 30000),
  });

  const run = data?.activeRun ?? null;
  const feed = data?.feed ?? [];
  const sourcingFeed = feed.filter((e) => SOURCING_EVENTS.has(e.type));
  const applyFeedAll = feed.filter((e) => APPLY_EVENTS.has(e.type));
  // Milestones only by default — the raw step stream ("Analyserar sida 3",
  // "Läste steg 2 — 0 fält", per-poll countdowns) drowned what actually matters.
  const applyFeed = showDetails ? applyFeedAll : applyFeedAll.filter((e) => {
    if (e.type !== 'WORKER_STEP') return true;
    const step = String((e.payload as Record<string, unknown> | null)?.step ?? '');
    return MILESTONE_STEP.test(step);
  });
  const worker = data?.worker ?? { queued: 0, active: 0, busy: false, waiting: 0, failed: 0 };
  const waitpoints = waitpointData?.waitpoints ?? [];
  // Only spin when a worker is ACTUALLY processing right now (live lease) — not when
  // there's merely a backlog or a stale in-flight record (that spun forever).
  const workerWorking = worker.busy === true;

  async function resolveWaitpoint(id: string) {
    setResolving(id);
    try {
      await fetch('/api/waitpoints/resolve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, resolution: { confirmed: true } }),
      });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['waitpoints'] }),
        queryClient.invalidateQueries({ queryKey: ['activity'] }),
      ]);
    } finally {
      setResolving(null);
    }
  }

  return (
    <div className={`space-y-3 ${className}`}>
      <div className="overflow-hidden rounded-xl border border-border bg-card">
        <div className="border-b border-border px-4 py-3">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <p className="flex items-center gap-2 text-sm font-medium">
                <Activity className="size-4 text-brand" aria-hidden="true" />
                Operativ visualisering
              </p>
              <p className="mt-1 text-xs text-muted-foreground">
                Byggd från riktiga run-, job-, waitpoint- och worker-events. Inte en fristående status-text.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <span className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium ${workerWorking ? 'bg-emerald-100 text-emerald-800' : worker.waiting > 0 ? 'bg-amber-100 text-amber-900' : 'bg-muted text-muted-foreground'}`}>
                {workerWorking ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : worker.waiting > 0 ? <Clock className="size-3.5" aria-hidden="true" /> : <Check className="size-3.5" aria-hidden="true" />}
                {workerWorking ? 'Webb-agent arbetar' : worker.waiting > 0 ? 'Hård blocker' : 'Worker idle'}
              </span>
              {run && (
                <span className="inline-flex items-center gap-1.5 rounded-full bg-brand/10 px-2.5 py-1 text-xs font-medium text-brand">
                  <Clock className="size-3.5" aria-hidden="true" />
                  {run.phase ? (PHASE[run.phase] ?? run.phase) : 'Arbetar'}
                </span>
              )}
            </div>
          </div>
        </div>

        {run && (
          <div className="border-b border-border bg-brand/5 px-4 py-3">
            {run.note && <p className="text-xs text-muted-foreground">{run.note}</p>}
            <div className="mt-2 grid grid-cols-3 gap-2 text-xs">
              <Metric icon={Search} label="Hämtade" value={run.fetched} />
              <Metric icon={Gauge} label="Poängsatta" value={run.scored} />
              <Metric icon={FileText} label="Utkast" value={run.ranked} />
            </div>
          </div>
        )}

        <ScriptTracker
          run={run}
          worker={worker}
          worklist={worklist}
          feed={applyFeedAll.length > 0 ? applyFeedAll : feed}
          isLoading={isLoading}
        />

        <MissionPanel run={run} worker={worker} waitpointCount={waitpoints.length} />

        {waitpoints.length > 0 && (
          <div className="border-b border-amber-200 bg-amber-50/80 px-4 py-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <p className="text-sm font-medium text-amber-950">Hård blocker ({waitpoints.length})</p>
                <p className="text-xs text-amber-800">Endast CAPTCHA, BankID/2FA, verifieringskod eller saknad sann information ska hamna här.</p>
              </div>
              <a href="/waitpoints" className="text-xs font-medium text-amber-900 underline">Öppna hela kön</a>
            </div>
            <ul className="mt-2 space-y-1.5">
              {waitpoints.slice(0, 3).map((wp) => (
                <WaitpointAction
                  key={wp.id}
                  waitpoint={wp}
                  resolving={resolving === wp.id}
                  onResolve={() => void resolveWaitpoint(wp.id)}
                />
              ))}
            </ul>
          </div>
        )}

        <Worklist data={worklist} />

        <div className="grid gap-0 md:grid-cols-2">
          <ActivityColumn
            title="Sökning & scoring"
            subtitle="Det agenten faktiskt hämtar, poängsätter och skriver."
            empty={run ? 'Startar sökning och scoring…' : 'Inget sökflöde pågår.'}
            isLoading={isLoading}
            feed={sourcingFeed}
          />
          <ActivityColumn
            title="Ansökningar & worker"
            subtitle="Det som faktiskt skickar mejl, fyller formulär, skapar konton och fortsätter genom mjuka fel."
            empty={
              worker.queued || worker.waiting || worker.failed
                ? 'Worker-status finns, men inga nya events ännu.'
                : 'Välj jobb i Ansökningar för att starta worker-flödet.'
            }
            isLoading={isLoading}
            feed={applyFeed}
            footer={
              <div className="border-t border-border">
                <div className="grid grid-cols-4 gap-2 p-2 text-xs">
                  <Metric icon={Globe} label="Kö" value={worker.queued} compact />
                  <Metric icon={MousePointerClick} label="Aktiv" value={worker.active} compact />
                  <Metric icon={Clock} label="Hårda blockers" value={worker.waiting} compact />
                  <Metric icon={ShieldAlert} label="Patchkö" value={worker.failed} compact />
                </div>
                <button
                  type="button"
                  onClick={() => setShowDetails((v) => !v)}
                  className="w-full border-t border-border px-2 py-1.5 text-xs text-muted-foreground hover:bg-muted/50"
                >
                  {showDetails ? 'Visa bara milstolpar' : `Visa alla detaljsteg (${applyFeedAll.length})`}
                </button>
              </div>
            }
          />
        </div>
      </div>
    </div>
  );
}

function phaseLabel(phase: string | null | undefined): string {
  if (!phase) return 'Väntar på nästa steg';
  const labels: Record<string, string> = {
    CLAIMED: 'Workern har claimat jobbet',
    STARTING: 'Öppnar browser',
    CHECKING_BROWSER_HEALTH: 'Kontrollerar browser-session',
    LOCAL_STAGEHAND_OWNED_RUNNING: 'Stagehand fyller/fortsätter formuläret',
    SKYVERN_RUNNING: 'Molnagent arbetar',
    SUBMITTED_VERIFIED: 'Verifierad submit',
    VERIFIED_BY_GMAIL_CONFIRMATION: 'Verifierad via Gmail-kvitto',
    SUBMIT_UNVERIFIED: 'Submit klickad men ej verifierad',
    EMAIL_OR_HUMAN_VERIFICATION_REQUIRED: 'Verifieringskod/2FA krävs',
    CAPTCHA_HANDOFF: 'CAPTCHA kräver handoff',
    LOGIN_HANDOFF: 'Login kräver handoff',
    MAINTENANCE_LEASE_EXPIRED_RETRY: 'Återköad efter utgången lease',
  };
  return labels[phase] ?? phase.toLowerCase().replaceAll('_', ' ');
}

function statusLabel(status: string | null | undefined): string {
  if (!status) return 'idle';
  const labels: Record<string, string> = {
    QUEUED: 'köad',
    PREPARING: 'förbereder',
    BROWSER_RUNNING: 'arbetar i browser',
    RETRY_SCHEDULED: 'retry schemalagd',
    BLOCKED_HUMAN: 'hård blocker',
    SUBMIT_UNVERIFIED: 'osäker submit',
    SUBMITTED_VERIFIED: 'verifierad',
    FAILED: 'patchkö',
    SKIPPED: 'hoppad',
  };
  return labels[status] ?? status.toLowerCase().replaceAll('_', ' ');
}

function feedSummary(e: FeedItem): { main: string; sub: string; Icon: typeof Activity; isReport: boolean } {
  const meta = EVENT[e.type] ?? { label: e.type, Icon: Activity };
  const p = (e.payload && typeof e.payload === 'object' ? e.payload : {}) as Record<string, unknown>;
  const score = e.type === 'SCORED' && 'score' in p ? Math.round(Number(p.score) * 100) : null;
  const main =
    e.type === 'WORKER_STEP' && typeof p.step === 'string' ? p.step
    : `${meta.label}${score !== null ? ` (${score}%)` : ''}`;
  const detail =
    typeof p.detail === 'string' ? p.detail
    : typeof p.error === 'string' ? p.error
    : typeof p.angle === 'string' ? p.angle
    : null;
  const jobLine = e.title ? `${e.title}${e.company ? ` · ${e.company}` : ''}` : '';
  return {
    main,
    sub: [jobLine, detail].filter(Boolean).join(' — '),
    Icon: meta.Icon,
    isReport: main === 'Slutrapport',
  };
}

function ScriptTracker({
  run,
  worker,
  worklist,
  feed,
  isLoading,
}: {
  run: ActivityData['activeRun'];
  worker: NonNullable<ActivityData['worker']>;
  worklist?: { running: WorkItem[]; waiting: WorkItem[]; blocked: WorkItem[]; finished: WorkItem[] };
  feed: FeedItem[];
  isLoading: boolean;
}) {
  const running = worklist?.running ?? [];
  const waiting = worklist?.waiting ?? [];
  const blocked = worklist?.blocked ?? [];
  const finished = worklist?.finished ?? [];
  const task = worker.currentTask ?? null;
  const currentTitle = task?.job
    ? `${task.job.title} · ${task.job.company}`
    : running[0]
      ? `${running[0].title ?? running[0].jobKey}${running[0].company ? ` · ${running[0].company}` : ''}`
      : run
        ? (run.phase ? (PHASE[run.phase] ?? run.phase) : 'Sökning pågår')
        : null;
  const currentPhase = task
    ? phaseLabel(task.phase)
    : running[0]
      ? phaseLabel(running[0].phase)
      : run
        ? `${run.fetched} hämtade · ${run.scored} poängsatta · ${run.ranked} utkast`
        : 'Ingen aktiv browser-task.';
  const next = waiting[0] ?? null;
  const queueCount = running.length + waiting.length + blocked.length;
  const live = worker.busy === true || Boolean(run);
  const latest = feed.slice(0, 7);

  return (
    <section className="border-b border-border bg-[linear-gradient(180deg,hsl(var(--muted)/0.55),hsl(var(--card)))] px-4 py-4">
      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(320px,0.75fr)]">
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <p className="flex items-center gap-2 text-sm font-semibold">
                <Radio className={`size-4 ${live ? 'text-emerald-600' : 'text-muted-foreground'}`} aria-hidden="true" />
                Agentens manus
              </p>
              <p className="mt-1 text-xs text-muted-foreground">
                Läs detta som arbetsordern: vad agenten gör nu, vad som kommer efteråt och när uppdraget räknas som klart.
              </p>
            </div>
            <span className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium ${live ? 'bg-emerald-100 text-emerald-800' : queueCount > 0 ? 'bg-sky-100 text-sky-800' : 'bg-muted text-muted-foreground'}`}>
              {live ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : <CircleDot className="size-3.5" aria-hidden="true" />}
              {live ? 'Live' : queueCount > 0 ? 'Kö redo' : 'Väntar på uppdrag'}
            </span>
          </div>

          <div className="grid gap-2 md:grid-cols-3">
            <ScriptCard
              icon={MousePointerClick}
              label="Nu"
              title={currentTitle ?? 'Ingen aktiv task'}
              body={currentPhase}
              active={live || running.length > 0}
            />
            <ScriptCard
              icon={ArrowRight}
              label="Nästa"
              title={next ? `${next.title ?? next.jobKey}${next.company ? ` · ${next.company}` : ''}` : blocked.length > 0 ? 'Blocker behöver tydlig åtgärd' : 'Ingen kö'}
              body={next ? `${statusLabel(next.status)} · ${phaseLabel(next.phase)}` : blocked.length > 0 ? `${blocked.length} stopp ligger i blocker-kolumnen.` : 'När du väljer jobb hamnar turordningen här.'}
            />
            <ScriptCard
              icon={CheckCircle2}
              label="Klart när"
              title={finished.length > 0 ? `${finished.length} färdiga senaste dygnet` : 'Verifiering saknas ännu'}
              body="Verifierad submit räknas bara via portalstatus, tack-sida eller arbetsgivar-/Gmail-kvitto. Osäkra submits hålls separerade."
            />
          </div>
        </div>

        <div className="rounded-lg border border-border bg-background/80">
          <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2">
            <p className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              <ClipboardList className="size-3.5" aria-hidden="true" />
              Live-spår
            </p>
            <span className="text-xs text-muted-foreground">{latest.length} steg</span>
          </div>
          <ol className="max-h-64 space-y-0 overflow-auto p-2">
            {isLoading ? (
              <li className="px-2 py-6 text-center text-sm text-muted-foreground">Laddar live-spår…</li>
            ) : latest.length === 0 ? (
              <li className="px-2 py-6 text-center text-sm text-muted-foreground">
                När agenten börjar arbeta visas varje viktig handling här i ordning.
              </li>
            ) : (
              latest.map((event, index) => {
                const { main, sub, Icon, isReport } = feedSummary(event);
                return (
                  <li key={event.id} className="grid grid-cols-[18px_minmax(0,1fr)_auto] gap-2 px-2 py-1.5 text-sm">
                    <span className="relative mt-0.5 flex justify-center">
                      <span className={`flex size-4 items-center justify-center rounded-full border ${index === 0 ? 'border-emerald-500 bg-emerald-50 text-emerald-700' : 'border-border bg-card text-muted-foreground'}`}>
                        <Icon className="size-2.5" aria-hidden="true" />
                      </span>
                      {index < latest.length - 1 && <span className="absolute top-4 h-5 w-px bg-border" aria-hidden="true" />}
                    </span>
                    <span className="min-w-0">
                      <span className={`block truncate font-medium ${isReport ? 'text-brand' : 'text-foreground'}`} title={main}>{main}</span>
                      {sub && <span className="block truncate text-xs text-muted-foreground" title={sub}>{sub}</span>}
                    </span>
                    <span className="pt-0.5 text-xs text-muted-foreground">{relTime(event.at)}</span>
                  </li>
                );
              })
            )}
          </ol>
        </div>
      </div>
    </section>
  );
}

function ScriptCard({
  icon: Icon,
  label,
  title,
  body,
  active = false,
}: {
  icon: typeof Activity;
  label: string;
  title: string;
  body: string;
  active?: boolean;
}) {
  return (
    <div className={`rounded-lg border px-3 py-3 ${active ? 'border-emerald-200 bg-emerald-50/60' : 'border-border bg-background/80'}`}>
      <p className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
        <Icon className={`size-3.5 ${active ? 'text-emerald-700' : ''}`} aria-hidden="true" />
        {label}
      </p>
      <p className="mt-1 truncate text-sm font-medium" title={title}>{title}</p>
      <p className="mt-1 line-clamp-3 text-xs leading-relaxed text-muted-foreground">{body}</p>
    </div>
  );
}

function MissionPanel({
  run,
  worker,
  waitpointCount,
}: {
  run: ActivityData['activeRun'];
  worker: NonNullable<ActivityData['worker']>;
  waitpointCount: number;
}) {
  const task = worker.currentTask ?? null;
  const taskCounts = worker.tasks ?? {
    queued: worker.queued,
    running: worker.busy ? 1 : 0,
    retrying: 0,
    blocked: worker.waiting,
    unverified: 0,
    verified: 0,
    failed: worker.failed,
  };
  const jobName = task?.job ? `${task.job.title} · ${task.job.company}` : null;
  const hasApplyWork = taskCounts.queued + taskCounts.running + taskCounts.retrying + taskCounts.blocked + taskCounts.unverified > 0;

  const mission = run
    ? 'Hitta relevanta jobb, poängsätta dem mot profilen och skapa ansökningsunderlag.'
    : hasApplyWork
      ? 'Färdigställa valda ansökningar: fylla formulär, ladda upp CV, skapa/logga in konto vid behov, skicka och verifiera.'
      : 'Ingen aktiv körning. Välj jobb i Ansökningar eller starta en sökning för att ge agenten ett uppdrag.';

  const now = worker.busy && task
    ? `${statusLabel(task.status)}: ${jobName ?? 'valt jobb'} · ${phaseLabel(task.phase)}`
    : task
      ? `${statusLabel(task.status)}: ${jobName ?? 'jobb i pipeline'} · ${phaseLabel(task.phase)}`
      : run
        ? `${run.phase ? (PHASE[run.phase] ?? run.phase) : 'Arbetar'} · ${run.fetched} hämtade, ${run.scored} poängsatta`
        : waitpointCount > 0
          ? `${waitpointCount} hård blocker väntar på åtgärd`
          : 'Idle';

  const continuation = hasApplyWork
    ? 'Fortföljer med lease + retry: mjuka fel återköas, Stagehand används som fallback, maintenance städar fastnade tasks.'
    : run
      ? 'Fortföljer tills tidsbudgeten är slut: hämta fler jobb, poängsätt, ranka och skriv utkast.'
      : 'När ett uppdrag startas visas nästa handling här innan worker-events börjar rulla.';

  const done = hasApplyWork
    ? 'Klar först när varje task är verifierad submit, osäker submit, hård blocker, patchkö eller hoppad. APPLIED sätts bara vid portal/Gmail-bekräftelse.'
    : run
      ? 'Sökflödet är klart när sessionens tidsbudget är slut och resultatet är sparat i pipeline.'
      : 'Färdigstatus visas här när en run finns.';

  // IDLE = one calm line, not four near-empty cards eating half the screen.
  const idle = !run && !hasApplyWork && !task && waitpointCount === 0;
  if (idle) {
    return (
      <div className="border-b border-border bg-muted/25 px-4 py-2">
        <p className="text-xs text-muted-foreground">
          <span className="font-medium text-foreground">Vilar.</span> Välj jobb i listan nedan och tryck Ansök — eller starta en sökning — så visas uppdraget här.
        </p>
      </div>
    );
  }
  return (
    <div className="border-b border-border bg-muted/25 px-4 py-3">
      <div className="grid gap-2 md:grid-cols-4">
        <MissionItem label="Uppdrag" value={mission} />
        <MissionItem label="Nu" value={now} strong={worker.busy === true || Boolean(run)} />
        <MissionItem label="Fortföljer så här" value={continuation} />
        <MissionItem label="Klar när" value={done} />
      </div>
      {task && (
        <div className="mt-2 flex flex-wrap gap-2 text-xs text-muted-foreground">
          <span className="rounded-full border border-border bg-background px-2 py-1">Provider: {task.provider ?? 'Generic'}</span>
          <span className="rounded-full border border-border bg-background px-2 py-1">Försök: {task.attemptCount}</span>
          <span className="rounded-full border border-border bg-background px-2 py-1">Uppdaterad: {relTime(task.updatedAt)}</span>
        </div>
      )}
    </div>
  );
}

function MissionItem({ label, value, strong = false }: { label: string; value: string; strong?: boolean }) {
  return (
    <div className="rounded-lg border border-border bg-background px-3 py-2">
      <p className="text-[11px] font-medium uppercase tracking-[0.12em] text-muted-foreground">{label}</p>
      <p className={`mt-1 text-xs leading-relaxed ${strong ? 'font-medium text-foreground' : 'text-muted-foreground'}`}>{value}</p>
    </div>
  );
}

function parsePrompt(prompt: unknown): WaitpointPrompt {
  return prompt && typeof prompt === 'object' ? (prompt as WaitpointPrompt) : {};
}

function waitpointNeedsEmailVerification(prompt: WaitpointPrompt): boolean {
  const text = `${prompt.summary ?? ''} ${prompt.provider ?? ''} ${(prompt.missing ?? []).map((m) => `${m.label ?? ''} ${m.reason ?? ''}`).join(' ')}`.toLowerCase();
  return /email_or_2fa|2fa|mfa|verification|verifier|bekräft|e-?post|sms|kod|code|magic link/.test(text);
}

function displayWaitpointSummary(prompt: WaitpointPrompt): string | null {
  if (waitpointNeedsEmailVerification(prompt)) {
    return 'E-postverifiering krävs. Klistra in kod/magic-link eller kör automatiskt igen när inbox/Gmail är ansluten.';
  }
  return prompt.summary ?? null;
}

function waitpointCopy(kind: string, prompt?: WaitpointPrompt) {
  if (kind === 'SOLVE_CAPTCHA') return { title: 'CAPTCHA kräver dig', action: 'Done, fortsätt' };
  if (prompt && waitpointNeedsEmailVerification(prompt)) return { title: 'E-postverifiering krävs', action: 'Försök igen' };
  if (kind === 'ANSWER_QUESTION') return { title: 'Sann info/verifiering krävs', action: 'Klart, fortsätt' };
  if (kind === 'CONFIRM_SUBMIT') return { title: 'Autopilot-submit', action: 'Fortsätt' };
  return { title: 'Väntar på dig', action: 'Fortsätt' };
}

function waitpointQuestions(prompt: WaitpointPrompt): { label: string; transient: boolean }[] {
  const isEmailVerification = waitpointNeedsEmailVerification(prompt);
  const explicit = (prompt.missing ?? [])
    .map((m) => {
      const rawLabel = (m.label ?? '').trim();
      const label = isEmailVerification && /^(login\/konto|login|konto)$/i.test(rawLabel)
        ? 'Verifieringskod eller magic link från e-post/SMS'
        : rawLabel;
      return { label, transient: /kod|code|2fa|mfa|verifier|bekräft|login|konto|magic link|bankid/i.test(`${label} ${m.reason ?? ''}`) };
    })
    .filter((q, i, arr) => q.label && q.label.length <= 120 && arr.findIndex((x) => x.label === q.label) === i)
    .filter((q) => !/^captcha$/i.test(q.label));
  if (explicit.length > 0) return explicit.slice(0, 8);
  if (isEmailVerification) {
    return [{ label: 'Verifieringskod eller magic link från e-post/SMS', transient: true }];
  }
  const text = `${prompt.summary ?? ''} ${prompt.provider ?? ''}`.toLowerCase();
  if (/login|konto|account|sign in|logga in/.test(text)) return [{ label: 'Vad saknas för login/konto på sidan?', transient: true }];
  return [];
}

function WaitpointAction({
  waitpoint,
  resolving,
  onResolve,
}: {
  waitpoint: Waitpoint;
  resolving: boolean;
  onResolve: () => void;
}) {
  const queryClient = useQueryClient();
  const prompt = parsePrompt(waitpoint.prompt);
  const copy = waitpointCopy(waitpoint.kind, prompt);
  const title = waitpoint.job ? `${waitpoint.job.title} · ${waitpoint.job.company}` : (prompt.summary || 'Ansökan behöver åtgärd');
  const summary = displayWaitpointSummary(prompt);
  const detail = [prompt.provider, summary && waitpoint.job ? summary : null].filter(Boolean).join(' · ');
  const liveUrl = prompt.liveViewUrl || '';
  const applyUrl = prompt.applyUrl || waitpoint.job?.apply_target || waitpoint.job?.url || '';
  // Real answers instead of a blind confirm: the questions the worker couldn't
  // answer become inputs; saved answers land in Ansökningsinfo and the job requeues.
  const questionDefs = waitpointQuestions(prompt);
  const questions = questionDefs.map((q) => q.label);
  const [values, setValues] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const answerable = waitpoint.kind === 'ANSWER_QUESTION' && questions.length > 0;
  const filledAnswers = questions.map((q) => ({ label: q, value: (values[q] ?? '').trim() })).filter((a) => a.value);

  async function saveAnswers() {
    if (filledAnswers.length === 0) return;
    setSaving(true);
    try {
      const res = await fetch('/api/waitpoints/answer', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: waitpoint.id,
          answers: filledAnswers.map((answer) => ({
            ...answer,
            transient: questionDefs.find((q) => q.label === answer.label)?.transient ?? false,
          })),
        }),
      });
      if (res.ok) {
        setSaved(true);
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: ['waitpoints'] }),
          queryClient.invalidateQueries({ queryKey: ['activity'] }),
          queryClient.invalidateQueries({ queryKey: ['worklist'] }),
        ]);
      }
    } finally {
      setSaving(false);
    }
  }

  return (
    <li className="rounded-lg border border-amber-200 bg-card px-3 py-2 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="min-w-0 flex-1">
          <span className="block truncate font-medium">{copy.title}: {title}</span>
          {detail && <span className="block truncate text-xs text-muted-foreground">{detail}</span>}
        </span>
        <span className="flex shrink-0 gap-2">
          {liveUrl && (
            <button
              type="button"
              onClick={() => window.open(liveUrl, '_blank', 'noopener,noreferrer')}
              className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border px-2.5 text-xs font-medium hover:bg-muted"
            >
              <ExternalLink className="size-3.5" aria-hidden="true" />
              Live browser
            </button>
          )}
          {!liveUrl && applyUrl && (
            <button
              type="button"
              onClick={() => window.open(applyUrl, '_blank', 'noopener,noreferrer')}
              className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border px-2.5 text-xs font-medium hover:bg-muted"
            >
              <ExternalLink className="size-3.5" aria-hidden="true" />
              Öppna ansökan
            </button>
          )}
          {!answerable && (
            <button
              type="button"
              disabled={resolving}
              onClick={onResolve}
              className="inline-flex h-8 items-center gap-1.5 rounded-md bg-foreground px-2.5 text-xs font-medium text-background disabled:opacity-60"
            >
              {resolving ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : <Check className="size-3.5" aria-hidden="true" />}
              {copy.action}
            </button>
          )}
        </span>
      </div>
      {answerable && !saved && (
        <div className="mt-2 space-y-1.5 rounded-md bg-amber-50 p-2">
          {questions.map((q) => (
            <label key={q} className="block">
              <span className="mb-0.5 block truncate text-xs font-medium text-amber-950" title={q}>{q}</span>
              <input
                type="text"
                value={values[q] ?? ''}
                onChange={(e) => setValues((v) => ({ ...v, [q]: e.target.value }))}
                placeholder="Skriv ditt sanna svar…"
                className="h-8 w-full rounded-md border border-amber-200 bg-white px-2 text-sm outline-none focus:border-amber-400"
              />
            </label>
          ))}
          <div className="flex items-center justify-between gap-2 pt-1">
            <p className="text-[11px] text-amber-800">
              {questionDefs.some((q) => q.transient)
                ? 'Detta används bara för den här ansökan och sparas inte som profilfakta.'
                : 'Svaren sparas i din Ansökningsinfo och återanvänds i alla framtida ansökningar.'}
            </p>
            <span className="flex shrink-0 gap-2">
              {questionDefs.some((q) => q.transient) && (
                <button
                  type="button"
                  disabled={resolving}
                  onClick={onResolve}
                  className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border bg-background px-2.5 text-xs font-medium hover:bg-muted disabled:opacity-50"
                >
                  {resolving ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : <RotateCcw className="size-3.5" aria-hidden="true" />}
                  Försök igen
                </button>
              )}
              <button
                type="button"
                disabled={saving || filledAnswers.length === 0}
                onClick={() => void saveAnswers()}
                className="inline-flex h-8 items-center gap-1.5 rounded-md bg-foreground px-2.5 text-xs font-medium text-background disabled:opacity-50"
              >
                {saving ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : <Check className="size-3.5" aria-hidden="true" />}
                Spara svar & försök igen
              </button>
            </span>
          </div>
        </div>
      )}
      {saved && (
        <p className="mt-2 rounded-md bg-emerald-50 p-2 text-xs text-emerald-800">
          Svar sparade — jobbet är återköat och körs om med den nya informationen.
        </p>
      )}
    </li>
  );
}

function Metric({
  icon: Icon,
  label,
  value,
  compact = false,
}: {
  icon: typeof Activity;
  label: string;
  value: number;
  compact?: boolean;
}) {
  return (
    <div className={`rounded-lg border border-border bg-background/70 ${compact ? 'px-2 py-1.5' : 'px-3 py-2'}`}>
      <p className="flex items-center gap-1.5 text-muted-foreground">
        <Icon className="size-3.5" aria-hidden="true" />
        {label}
      </p>
      <p className="mt-0.5 font-medium tabular-nums">{value}</p>
    </div>
  );
}

function ActivityColumn({
  title,
  subtitle,
  empty,
  isLoading,
  feed,
  footer,
}: {
  title: string;
  subtitle: string;
  empty: string;
  isLoading: boolean;
  feed: FeedItem[];
  footer?: React.ReactNode;
}) {
  return (
    <section className="border-border md:border-l first:md:border-l-0">
      <div className="border-b border-border px-4 py-3">
        <p className="text-sm font-medium">{title}</p>
        <p className="mt-1 text-xs text-muted-foreground">{subtitle}</p>
      </div>
      <ul className="max-h-80 space-y-0.5 overflow-auto p-2">
        {isLoading ? (
          <li className="px-2 py-6 text-center text-sm text-muted-foreground">Laddar…</li>
        ) : feed.length === 0 ? (
          <li className="px-2 py-6 text-center text-sm text-muted-foreground">{empty}</li>
        ) : (
          feed.map((e) => <ActivityRow key={e.id} item={e} />)
        )}
      </ul>
      {footer}
    </section>
  );
}

type WorkItem = {
  taskId: string;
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
  answers?: Array<{ q: string; a: string }>;
};

const WORK_STATUS: Record<string, { label: string; tone: string }> = {
  BROWSER_RUNNING: { label: 'Kör nu', tone: 'bg-emerald-100 text-emerald-800' },
  QUEUED: { label: 'I kö', tone: 'bg-sky-100 text-sky-800' },
  RETRY_SCHEDULED: { label: 'Nytt försök', tone: 'bg-sky-100 text-sky-800' },
  BLOCKED_HUMAN: { label: 'Väntar på dig', tone: 'bg-amber-100 text-amber-900' },
  SUBMITTED_VERIFIED: { label: 'Skickad ✓', tone: 'bg-emerald-100 text-emerald-800' },
  SUBMIT_UNVERIFIED: { label: 'Obekräftad', tone: 'bg-amber-100 text-amber-900' },
  FAILED: { label: 'Misslyckades', tone: 'bg-red-100 text-red-800' },
  SKIPPED: { label: 'Hoppades över', tone: 'bg-muted text-muted-foreground' },
};

/**
 * The ordered work list: what runs NOW, the exact turordning for what waits,
 * what needs the user, and what finished with its quality report.
 */
function Worklist({ data }: { data?: { running: WorkItem[]; waiting: WorkItem[]; blocked: WorkItem[]; finished: WorkItem[] } }) {
  const { running = [], waiting = [], blocked = [], finished = [] } = data ?? {};
  const Row = ({ item, index }: { item: WorkItem; index?: number }) => {
    const isActive = item.status === 'BROWSER_RUNNING' || item.status === 'QUEUED' || item.status === 'RETRY_SCHEDULED';
    // A running task whose last DB touch is >16 min old has lost its lease —
    // honest label instead of a misleading eternal "Kör nu".
    const stale = item.status === 'BROWSER_RUNNING' && Date.now() - new Date(item.updatedAt).getTime() > 16 * 60 * 1000;
    const s = stale
      ? { label: 'Fastnat — städas automatiskt', tone: 'bg-amber-100 text-amber-900' }
      : WORK_STATUS[item.status] ?? { label: item.status, tone: 'bg-muted text-muted-foreground' };
    const answers = item.answers ?? [];
    return (
      <li className="flex flex-col gap-1 rounded-lg border border-border/60 px-3 py-2">
        <div className="flex items-center gap-2 text-sm">
          {typeof index === 'number' && <span className="shrink-0 text-xs font-semibold text-muted-foreground">{index + 1}.</span>}
          <span className="min-w-0 flex-1 truncate font-medium">{item.title ?? item.jobKey}{item.company ? <span className="font-normal text-muted-foreground"> · {item.company}</span> : null}</span>
          <span className={`shrink-0 rounded-full px-2 py-0.5 text-xs font-medium ${s.tone}`}>{s.label}</span>
        </div>
        {isActive ? (
          // Live rows show what happens NOW — never a stale report from an earlier
          // attempt (that juxtaposition made "Kör nu" + old outcome unreadable).
          <p className="truncate text-xs text-muted-foreground" title={item.phase ?? undefined}>
            {phaseLabel(item.phase)} · försök {item.attempts} · uppdaterad {relTime(item.updatedAt)}
          </p>
        ) : item.report ? (
          <p className="whitespace-normal text-xs text-muted-foreground">{item.report}</p>
        ) : item.lastError ? (
          <p className="truncate text-xs text-muted-foreground" title={item.lastError}>{item.lastError}</p>
        ) : null}
        {!isActive && answers.length > 0 && (
          <details className="text-xs">
            <summary className="cursor-pointer font-medium text-brand">
              Vad som fylldes i ({answers.length} fält)
            </summary>
            <dl className="mt-1.5 space-y-1 rounded-md bg-muted/40 p-2">
              {answers.map((qa, i) => (
                <div key={i} className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)] gap-2">
                  <dt className="truncate text-muted-foreground" title={qa.q}>{qa.q}</dt>
                  <dd className="whitespace-normal break-words font-medium">{qa.a}</dd>
                </div>
              ))}
            </dl>
          </details>
        )}
      </li>
    );
  };
  return (
    <div className="border-b border-border bg-card">
      <div className="border-b border-border px-4 py-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <p className="flex items-center gap-2 text-sm font-semibold">
              <Route className="size-4 text-brand" aria-hidden="true" />
              Arbetskö
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              Ett jobb i taget: aktiv task, turordning, blockers och slutrapporter. Kön ligger kvar även när workern vilar.
            </p>
          </div>
          <div className="grid grid-cols-4 gap-1.5 text-center text-xs">
            <QueueMetric label="Nu" value={running.length} tone="emerald" />
            <QueueMetric label="Nästa" value={waiting.length} tone="sky" />
            <QueueMetric label="Blockers" value={blocked.length} tone="amber" />
            <QueueMetric label="Klart" value={finished.length} tone="muted" />
          </div>
        </div>
      </div>
      <div className="grid gap-3 p-4 lg:grid-cols-4">
        <QueueColumn title="Nu" empty="Ingen browser-task aktiv.">
          {running.map((t) => <Row key={t.taskId} item={t} />)}
        </QueueColumn>
        <QueueColumn title="Nästa i tur" empty={data ? 'Ingen väntande kö.' : 'Laddar arbetskö…'}>
          {waiting.map((t, i) => <Row key={t.taskId} item={t} index={i} />)}
        </QueueColumn>
        <QueueColumn title="Behöver lösas" empty="Inga hårda blockers.">
          {blocked.map((t) => <Row key={t.taskId} item={t} />)}
        </QueueColumn>
        <QueueColumn title="Slutrapporter" empty="Inga avslutade ansökningar senaste dygnet.">
          {finished.map((t) => <Row key={t.taskId} item={t} />)}
        </QueueColumn>
      </div>
    </div>
  );
}

function QueueMetric({ label, value, tone }: { label: string; value: number; tone: 'emerald' | 'sky' | 'amber' | 'muted' }) {
  const toneClass =
    tone === 'emerald' ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
    : tone === 'sky' ? 'border-sky-200 bg-sky-50 text-sky-800'
    : tone === 'amber' ? 'border-amber-200 bg-amber-50 text-amber-900'
    : 'border-border bg-muted text-muted-foreground';
  return (
    <div className={`min-w-14 rounded-md border px-2 py-1 ${toneClass}`}>
      <p className="font-semibold tabular-nums">{value}</p>
      <p className="text-[10px]">{label}</p>
    </div>
  );
}

function QueueColumn({ title, empty, children }: { title: string; empty: string; children: ReactNode }) {
  const hasChildren = Array.isArray(children) ? children.length > 0 : Boolean(children);
  return (
    <section className="min-w-0 rounded-lg border border-border bg-background/70 p-3">
      <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">{title}</p>
      <ul className="max-h-80 space-y-1.5 overflow-auto">
        {hasChildren ? children : (
          <li className="rounded-lg border border-dashed border-border px-3 py-3 text-center text-xs text-muted-foreground">{empty}</li>
        )}
      </ul>
    </section>
  );
}

/**
 * Steps that matter for evaluating the agent's work. Everything else ("Analyserar
 * sida N", "Läste steg", poll countdowns) is noise behind the details toggle.
 */
export const MILESTONE_STEP =
  /^(Slutrapport|Skickade ansökan|Submit klickad|Köade|Öppnade ansökningssidan|Laddade upp CV|CV återbifogat|Fyllde \d|Lokal Stagehand(-superagent startar| klickade| kunde inte)|CAPTCHA|Pausad|Behöver sann information|Obligatoriska fält saknas|Obligatoriskt CV|Verifierad via|Fel\b|.*misslyckades|.*parkeras|Autopilot (eskalerar|går vidare))/i;

function ActivityRow({ item: e }: { item: FeedItem }) {
  const meta = EVENT[e.type] ?? { label: e.type, Icon: Activity };
  const Icon = meta.Icon;
  const p = (e.payload && typeof e.payload === 'object' ? e.payload : {}) as Record<string, unknown>;
  const score = e.type === 'SCORED' && 'score' in p ? Math.round(Number(p.score) * 100) : null;
  const main =
    e.type === 'WORKER_STEP' && typeof p.step === 'string' ? p.step
    : `${meta.label}${score !== null ? ` (${score}%)` : ''}`;
  const detail =
    typeof p.detail === 'string' ? p.detail
    : typeof p.error === 'string' ? p.error
    : typeof p.angle === 'string' ? p.angle
    : null;
  const jobLine = e.title ? `${e.title}${e.company ? ` · ${e.company}` : ''}` : '';
  // Always anchor the row to its job — the interleaved multi-job stream was
  // unreadable when rows only showed the step detail.
  const sub = [jobLine, detail].filter(Boolean).join(' — ');
  const isReport = main === 'Slutrapport';
  return (
    <li className={`flex items-start gap-2.5 rounded-lg px-2 py-1.5 text-sm hover:bg-muted/50 ${isReport ? 'border border-brand/30 bg-brand/5' : ''}`}>
      <Icon className={`mt-0.5 size-4 shrink-0 ${e.type === 'ERROR' ? 'text-destructive' : e.type === 'SUBMITTED' ? 'text-green-600' : isReport ? 'text-brand' : 'text-muted-foreground'}`} aria-hidden="true" />
      <span className="shrink-0 font-medium">{main}</span>
      <span className={`min-w-0 flex-1 text-muted-foreground ${isReport ? 'whitespace-normal' : 'truncate'}`} title={sub}>{sub}</span>
      <span className="shrink-0 text-xs text-muted-foreground">{relTime(e.at)}</span>
    </li>
  );
}
