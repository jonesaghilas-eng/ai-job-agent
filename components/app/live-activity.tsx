'use client';

import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useQueryClient } from '@tanstack/react-query';
import {
  Activity, Search, Gauge, ListOrdered, PenLine, Globe, Check, Clock, AlertTriangle, CheckCircle2, MousePointerClick,
  FileText, ShieldAlert, ExternalLink, Loader2,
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
  worker?: { queued: number; active: number; busy?: boolean; waiting: number; failed: number };
  feed: FeedItem[];
}
interface Waitpoint {
  id: string;
  job_key: string;
  kind: string;
  prompt: unknown;
  created_at: string;
}
interface WaitpointPrompt {
  summary?: string;
  applyUrl?: string | null;
  liveViewUrl?: string | null;
  provider?: string | null;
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
 * Polls /api/activity every 2s. Drop it on any page to make the AI's work visible.
 */
export function LiveActivity({ className = '' }: { className?: string }) {
  const queryClient = useQueryClient();
  const [resolving, setResolving] = useState<string | null>(null);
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
      const busy = !!d?.activeRun || (d?.worker?.active ?? 0) > 0 || (d?.worker?.queued ?? 0) > 0;
      return busy ? 5000 : 30000;
    },
  });
  const { data: waitpointData } = useQuery<{ waitpoints: Waitpoint[] }>({
    queryKey: ['waitpoints'],
    queryFn: () => fetch('/api/waitpoints').then((r) => r.json()),
    refetchIntervalInBackground: false,
    refetchInterval: (query) => ((query.state.data?.waitpoints?.length ?? 0) > 0 ? 10000 : 30000),
  });

  const run = data?.activeRun ?? null;
  const feed = data?.feed ?? [];
  const sourcingFeed = feed.filter((e) => SOURCING_EVENTS.has(e.type));
  const applyFeed = feed.filter((e) => APPLY_EVENTS.has(e.type));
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
              <div className="grid grid-cols-4 gap-2 border-t border-border p-2 text-xs">
                <Metric icon={Globe} label="Kö" value={worker.queued} compact />
                <Metric icon={MousePointerClick} label="Aktiv" value={worker.active} compact />
                <Metric icon={Clock} label="Hårda blockers" value={worker.waiting} compact />
                <Metric icon={ShieldAlert} label="Patchkö" value={worker.failed} compact />
              </div>
            }
          />
        </div>
      </div>
    </div>
  );
}

function parsePrompt(prompt: unknown): WaitpointPrompt {
  return prompt && typeof prompt === 'object' ? (prompt as WaitpointPrompt) : {};
}

function waitpointCopy(kind: string) {
  if (kind === 'SOLVE_CAPTCHA') return { title: 'CAPTCHA kräver dig', action: 'Done, fortsätt' };
  if (kind === 'ANSWER_QUESTION') return { title: 'Sann info/verifiering krävs', action: 'Klart, fortsätt' };
  if (kind === 'CONFIRM_SUBMIT') return { title: 'Autopilot-submit', action: 'Fortsätt' };
  return { title: 'Väntar på dig', action: 'Fortsätt' };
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
  const prompt = parsePrompt(waitpoint.prompt);
  const copy = waitpointCopy(waitpoint.kind);
  const detail = prompt.provider || prompt.summary || waitpoint.job_key;
  const liveUrl = prompt.liveViewUrl || '';
  const applyUrl = prompt.applyUrl || '';
  return (
    <li className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 bg-card px-3 py-2 text-sm">
      <span className="min-w-0 flex-1 truncate">
        <span className="font-medium">{copy.title}</span>
        <span className="text-muted-foreground"> · {detail}</span>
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
        <button
          type="button"
          disabled={resolving}
          onClick={onResolve}
          className="inline-flex h-8 items-center gap-1.5 rounded-md bg-foreground px-2.5 text-xs font-medium text-background disabled:opacity-60"
        >
          {resolving ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : <Check className="size-3.5" aria-hidden="true" />}
          {copy.action}
        </button>
      </span>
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
  const sub = detail ?? jobLine;
  return (
    <li className="flex items-center gap-2.5 rounded-lg px-2 py-1.5 text-sm hover:bg-muted/50">
      <Icon className={`size-4 shrink-0 ${e.type === 'ERROR' ? 'text-destructive' : e.type === 'SUBMITTED' ? 'text-green-600' : 'text-muted-foreground'}`} aria-hidden="true" />
      <span className="shrink-0 font-medium">{main}</span>
      <span className="min-w-0 flex-1 truncate text-muted-foreground" title={sub}>{sub}</span>
      <span className="shrink-0 text-xs text-muted-foreground">{relTime(e.at)}</span>
    </li>
  );
}
