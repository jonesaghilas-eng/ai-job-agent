'use client';

import { useQuery } from '@tanstack/react-query';
import {
  Activity, Search, Gauge, ListOrdered, PenLine, Globe, Check, Clock, AlertTriangle, CheckCircle2, MousePointerClick,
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
  feed: FeedItem[];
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
  WAITPOINT_CREATED: { label: 'Ifylld — väntar på din bekräftelse', Icon: Clock },
  WAITPOINT_RESOLVED: { label: 'Du godkände', Icon: Check },
  WAITPOINT_EXPIRED: { label: 'Bekräftelse löpte ut', Icon: Clock },
  WORKER_STEP: { label: 'Webb-agenten', Icon: MousePointerClick },
};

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
  const { data, isLoading } = useQuery<ActivityData>({
    queryKey: ['activity'],
    queryFn: () => fetch('/api/activity').then((r) => r.json()),
    refetchInterval: 2000,
  });

  const run = data?.activeRun ?? null;
  const feed = data?.feed ?? [];

  return (
    <div className={`overflow-hidden rounded-xl border border-border bg-card ${className}`}>
      {/* Active run banner — the "searching" state, never blank during a run. */}
      {run && (
        <div className="border-b border-border bg-brand/5 px-4 py-3">
          <p className="flex items-center gap-2 text-sm font-medium">
            <Search className="size-4 text-brand" aria-hidden="true" />
            {run.phase ? (PHASE[run.phase] ?? run.phase) : 'Arbetar…'}
          </p>
          {run.note && <p className="mt-1 text-xs text-muted-foreground">{run.note}</p>}
          <div className="mt-2 flex flex-wrap gap-3 text-xs text-muted-foreground">
            <span>🔎 {run.fetched} hämtade</span>
            <span>📊 {run.scored} poängsatta</span>
            <span>✍️ {run.ranked} ansökningar</span>
          </div>
        </div>
      )}

      <ul className="max-h-80 space-y-0.5 overflow-auto p-2">
        {isLoading ? (
          <li className="px-2 py-6 text-center text-sm text-muted-foreground">Laddar…</li>
        ) : feed.length === 0 ? (
          <li className="px-2 py-6 text-center text-sm text-muted-foreground">
            {run ? 'Startar…' : 'Inget pågår just nu. Kör agenten eller ansök till ett jobb för att se den arbeta här.'}
          </li>
        ) : (
          feed.map((e) => {
            const meta = EVENT[e.type] ?? { label: e.type, Icon: Activity };
            const Icon = meta.Icon;
            const p = (e.payload && typeof e.payload === 'object' ? e.payload : {}) as Record<string, unknown>;
            const score =
              e.type === 'SCORED' && 'score' in p ? Math.round(Number(p.score) * 100) : null;
            // WORKER_STEP carries the human step text + detail; ERROR carries a reason.
            const main =
              e.type === 'WORKER_STEP' && typeof p.step === 'string' ? p.step
              : `${meta.label}${score !== null ? ` (${score}%)` : ''}`;
            const detail =
              typeof p.detail === 'string' ? p.detail
              : typeof p.error === 'string' ? p.error
              : null;
            const jobLine = e.title ? `${e.title}${e.company ? ` · ${e.company}` : ''}` : '';
            const sub = detail ?? jobLine;
            return (
              <li key={e.id} className="flex items-center gap-2.5 rounded-lg px-2 py-1.5 text-sm hover:bg-muted/50">
                <Icon className={`size-4 shrink-0 ${e.type === 'ERROR' ? 'text-destructive' : e.type === 'SUBMITTED' ? 'text-green-600' : 'text-muted-foreground'}`} aria-hidden="true" />
                <span className="shrink-0 font-medium">{main}</span>
                <span className="min-w-0 flex-1 truncate text-muted-foreground" title={sub}>{sub}</span>
                <span className="shrink-0 text-xs text-muted-foreground">{relTime(e.at)}</span>
              </li>
            );
          })
        )}
      </ul>
    </div>
  );
}
