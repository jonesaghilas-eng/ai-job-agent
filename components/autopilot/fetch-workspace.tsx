'use client';

import Link from 'next/link';
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowUpRight,
  CheckCircle2,
  Clock3,
  Database,
  Loader2,
  Search,
  ShieldCheck,
  WalletCards,
} from 'lucide-react';
import { toast } from 'sonner';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { cn } from '@/lib/utils';
import { SESSION_DURATIONS } from '@/lib/model-lock';
import {
  api,
  commandHeaders,
  friendlyError,
  object,
  type AutomationSession,
  type RunDetail,
  type RunJob,
  type RunRow,
} from './contracts';

const ACTIVE = new Set(['CREATED', 'RUNNING', 'PAUSED', 'INTERRUPTED']);

function assessmentLabel(decision: string | undefined) {
  if (decision === 'SHORTLISTED') return { label: 'Rekommenderas', className: 'border-emerald-200 bg-emerald-50 text-emerald-800' };
  if (decision === 'REJECTED') return { label: 'Avvisad', className: 'border-border bg-muted text-muted-foreground' };
  return { label: 'Behöver granskas', className: 'border-amber-200 bg-amber-50 text-amber-800' };
}

function percent(value: number | null | undefined) {
  return value == null ? '—' : `${Math.round(value * 100)}`;
}

export function FetchWorkspace() {
  const queryClient = useQueryClient();
  const [duration, setDuration] = useState(60);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [needle, setNeedle] = useState('');

  const sessionsQuery = useQuery({
    queryKey: ['automation-sessions'],
    queryFn: () => api<{ success: true; sessions: AutomationSession[] }>('/api/v1/automation-sessions?limit=20'),
    refetchInterval: 5_000,
  });
  const runsQuery = useQuery({
    queryKey: ['autopilot-runs', 'DISCOVERY'],
    queryFn: () => api<{ success: true; runs: RunRow[] }>('/api/v1/autopilot-runs?runType=DISCOVERY&limit=20'),
    refetchInterval: 5_000,
  });
  const policyQuery = useQuery({
    queryKey: ['autonomy-policy'],
    queryFn: () => api<{ success: true; policy: { enabled: boolean; paused: boolean; minScoreThreshold: number }; policyHash: string }>('/api/v1/autonomy/policy'),
  });
  const readinessQuery = useQuery({
    queryKey: ['autonomy-readiness'],
    queryFn: () => api<{ success: true; readiness: { globalPaused: boolean; profileProgress: number; blockers: string[]; capabilities: { fetchReady: boolean } } }>('/api/v1/autonomy/readiness'),
  });
  const queueQuery = useQuery({
    queryKey: ['application-queue'],
    queryFn: () => api<{ success: true; items: Array<{ status: string }> }>('/api/v1/application-queue'),
  });
  const sourcesQuery = useQuery({
    queryKey: ['job-sources'],
    queryFn: () => api<{ success: true; sources: Array<{ id: string; displayName: string; enabled: boolean; runtimeConfigured: boolean; health: string; circuit: string; errorCode: string | null; lastFetched: string | null }> }>('/api/v1/sources'),
  });

  const sourceMutation = useMutation({
    mutationFn: ({ source, enabled }: { source: string; enabled: boolean }) => api('/api/v1/sources', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ source, enabled }),
    }),
    onSuccess: async () => queryClient.invalidateQueries({ queryKey: ['job-sources'] }),
    onError: (error) => toast.error(friendlyError(error)),
  });

  const activeSession = sessionsQuery.data?.sessions.find((session) => ACTIVE.has(session.status)) ?? null;
  const runs = runsQuery.data?.runs ?? [];
  const selectedRun = runs.find((run) => ['PLANNING', 'RUNNING', 'PAUSED'].includes(run.status)) ?? runs[0] ?? null;
  const detailQuery = useQuery({
    queryKey: ['autopilot-run', 'DISCOVERY', selectedRun?.id],
    queryFn: () => api<{ success: true; run: RunDetail }>(`/api/v1/autopilot-runs/${selectedRun?.id}`),
    enabled: Boolean(selectedRun?.id),
    refetchInterval: selectedRun && ['PLANNING', 'RUNNING'].includes(selectedRun.status) ? 3_000 : false,
  });
  const run = detailQuery.data?.run ?? null;

  const rows = (() => {
    const jobs = new Map<string, RunJob>();
    for (const task of run?.evaluationTasks ?? []) if (task.job) jobs.set(task.job.id, task.job);
    return [...jobs.values()].map((job) => ({
      job,
      assessment: run?.assessments.find((item) => item.job_id === job.id && item.decision !== 'INVALIDATED') ?? null,
    })).filter(({ job }) => `${job.title} ${job.company} ${job.location ?? ''} ${job.source ?? ''}`.toLocaleLowerCase('sv').includes(needle.trim().toLocaleLowerCase('sv')));
  })();

  const startMutation = useMutation({
    mutationFn: () => api<{ success: true; session: AutomationSession }>('/api/v1/commands', {
      method: 'POST',
      headers: commandHeaders(),
      body: JSON.stringify({ command: 'RUN_SESSION', payload: { mode: 'FETCH', durationMinutes: duration } }),
    }),
    onSuccess: async () => {
      toast.success('Jobbhämtningen startade');
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['automation-sessions'] }),
        queryClient.invalidateQueries({ queryKey: ['autopilot-runs', 'DISCOVERY'] }),
      ]);
    },
    onError: (error) => toast.error(friendlyError(error)),
  });

  const sessionAction = useMutation({
    mutationFn: ({ id, action }: { id: string; action: 'PAUSE' | 'RESUME' | 'CANCEL' }) => api(`/api/v1/automation-sessions/${id}`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action }),
    }),
    onSuccess: async () => queryClient.invalidateQueries({ queryKey: ['automation-sessions'] }),
    onError: (error) => toast.error(friendlyError(error)),
  });

  const queueMutation = useMutation({
    mutationFn: () => api<{ success: true; results: Array<{ status: string }> }>('/api/v1/application-queue', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jobIds: [...selected], discoveryRunId: run?.id }),
    }),
    onSuccess: async (result) => {
      const ready = result.results.filter((item) => item.status === 'QUEUED').length;
      const review = result.results.length - ready;
      setSelected(new Set());
      toast.success(`${ready} jobb lades i kön${review ? ` · ${review} behöver granskas` : ''}`);
      await queryClient.invalidateQueries({ queryKey: ['application-queue'] });
    },
    onError: (error) => toast.error(friendlyError(error)),
  });

  const policy = policyQuery.data?.policy;
  const readiness = readinessQuery.data?.readiness;
  const profileVersion = run?.profileSnapshots.at(-1)?.version ?? null;
  const strategy = object(run?.strategy_json);
  const queries = Array.isArray(strategy.queries) ? strategy.queries.filter((item): item is string => typeof item === 'string') : [];
  const queueCount = queueQuery.data?.items.filter((item) => !['VERIFIED', 'CANCELLED'].includes(item.status)).length ?? 0;
  const running = Boolean(activeSession);

  return (
    <div className="space-y-4">
      {readiness?.globalPaused && (
        <Alert variant="warning">
          <AlertTitle>Global säkerhetspaus är aktiv</AlertTitle>
          <AlertDescription>Gränssnitt och data är tillgängliga, men inget Fetch- eller Apply-pass får starta innan pausen uttryckligen hävs.</AlertDescription>
        </Alert>
      )}
      {readiness && !readiness.capabilities.fetchReady && (
        <Alert>
          <AlertTitle>Fetch-profilen är {readiness.profileProgress}% klar</AlertTitle>
          <AlertDescription>{readiness.blockers.slice(0, 3).join(' · ')} <Link href="/onboarding" className="font-medium underline">Slutför onboarding</Link>.</AlertDescription>
        </Alert>
      )}
      {(!policy?.enabled || policy?.paused) && (
        <Alert variant="warning">
          <AlertTitle>{policy?.paused ? 'Autopilot-policyn är pausad' : 'Autopilot behöver aktiveras'}</AlertTitle>
          <AlertDescription>
            Inget arbete eller modellköp startas. <Link href="/settings" className="font-medium underline">Granska policyn i Inställningar</Link>.
          </AlertDescription>
        </Alert>
      )}

      <Card className="overflow-hidden border-primary/15 bg-gradient-to-br from-card via-card to-primary/[0.035]">
        <CardContent className="grid gap-5 p-5 lg:grid-cols-[minmax(0,1fr)_auto] lg:items-center">
          <div>
            <div className="flex items-center gap-2">
              <Search className="size-5 text-primary" />
              <h2 className="text-lg font-semibold">Nexus Fetch</h2>
              {activeSession?.mode === 'FETCH' ? <Badge>Arbetar</Badge> : null}
            </div>
            <p className="mt-2 max-w-2xl text-sm leading-6 text-muted-foreground">
              Hämtar från aktiva källor, validerar annonser och bedömer dem mot din verifierade onboarding. Inga ansökningar startas i ett rent hämtningspass.
            </p>
            <div className="mt-4 flex flex-wrap gap-2 text-xs text-muted-foreground">
              <span className="inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1.5"><Database className="size-3.5" /> Platsbanken + verifierade ATS-källor</span>
              <span className="inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1.5"><ShieldCheck className="size-3.5" /> Profil {profileVersion ? `v${profileVersion}` : 'ej snapshotad'}</span>
              <span className="inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1.5"><WalletCards className="size-3.5" /> $0.01 per pass</span>
              <span className="inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1.5"><CheckCircle2 className="size-3.5" /> Gräns {policy?.minScoreThreshold ?? 85}/100</span>
            </div>
          </div>
          <div className="min-w-72 space-y-3 rounded-lg border border-border bg-background/80 p-3 shadow-sm">
            <div className="flex items-center justify-between gap-3">
              <span className="inline-flex items-center gap-1.5 text-sm font-medium"><Clock3 className="size-4" /> Körtid</span>
              <div className="flex rounded-md border p-0.5">
                {SESSION_DURATIONS.map((minutes) => (
                  <button key={minutes} type="button" onClick={() => setDuration(minutes)} disabled={running} className={cn('rounded px-2 py-1 text-xs', duration === minutes ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:text-foreground')}>{minutes}m</button>
                ))}
              </div>
            </div>
            {activeSession ? (
              <div className="grid grid-cols-2 gap-2">
                <Button variant="outline" disabled={sessionAction.isPending} onClick={() => sessionAction.mutate({ id: activeSession.id, action: activeSession.status === 'PAUSED' ? 'RESUME' : 'PAUSE' })}>
                  {activeSession.status === 'PAUSED' ? 'Fortsätt' : 'Pausa'}
                </Button>
                <Button variant="destructive" disabled={sessionAction.isPending} onClick={() => sessionAction.mutate({ id: activeSession.id, action: 'CANCEL' })}>Stoppa</Button>
              </div>
            ) : (
              <Button className="w-full" onClick={() => startMutation.mutate()} disabled={startMutation.isPending || !policy?.enabled || policy.paused || readiness?.globalPaused || !readiness?.capabilities.fetchReady}>
                {startMutation.isPending ? <Loader2 className="animate-spin" /> : <Search />} Starta hämtning
              </Button>
            )}
            <p className="text-xs leading-5 text-muted-foreground">Ingen resultatgräns. Passet avslutas av körtid, budget, uttömda källor eller Stopp.</p>
          </div>
        </CardContent>
      </Card>

      {run && (
        <details className="rounded-lg border border-border bg-card px-4 py-3">
          <summary className="cursor-pointer text-sm font-medium">Sökstrategi och kördetaljer</summary>
          <div className="mt-3 grid gap-3 text-sm text-muted-foreground sm:grid-cols-3">
            <div><p className="text-xs uppercase tracking-wide">Mål</p><p className="mt-1 text-foreground">{run.goal}</p></div>
            <div><p className="text-xs uppercase tracking-wide">Sökfraser</p><p className="mt-1 text-foreground">{queries.join(', ') || 'Planeras'}</p></div>
            <div><p className="text-xs uppercase tracking-wide">Kostnad</p><p className="mt-1 font-mono text-foreground">${run.spent_usd.toFixed(4)} / ${run.budget_usd.toFixed(2)}</p></div>
          </div>
        </details>
      )}

      <details className="rounded-lg border border-border bg-card px-4 py-3">
        <summary className="cursor-pointer text-sm font-medium">Jobbkällor</summary>
        <div className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
          {(sourcesQuery.data?.sources ?? []).map((source) => (
            <div key={source.id} className="flex items-center justify-between gap-3 rounded-md border p-3">
              <div className="min-w-0">
                <p className="truncate text-sm font-medium">{source.displayName}</p>
                <p className="text-xs text-muted-foreground">{!source.runtimeConfigured ? 'Ej lokalt konfigurerad' : source.circuit !== 'CLOSED' ? `Pausad · ${source.errorCode ?? source.circuit}` : source.health === 'UNKNOWN' ? 'Redo · inte hämtad ännu' : source.health}</p>
              </div>
              <button type="button" role="switch" aria-checked={source.enabled} disabled={!source.runtimeConfigured || sourceMutation.isPending || running} onClick={() => sourceMutation.mutate({ source: source.id, enabled: !source.enabled })} className={cn('relative h-6 w-11 shrink-0 rounded-full transition-colors disabled:opacity-40', source.enabled ? 'bg-primary' : 'bg-muted')}><span className={cn('absolute top-1 size-4 rounded-full bg-background shadow transition-transform', source.enabled ? 'translate-x-6' : 'translate-x-1')} /></button>
            </div>
          ))}
          {!sourcesQuery.isLoading && !sourcesQuery.data?.sources.length && <p className="text-sm text-muted-foreground">Inga jobbkälla kunde läsas.</p>}
        </div>
      </details>

      <Card>
        <CardHeader className="gap-3 pb-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <CardTitle>Bedömda jobb</CardTitle>
            <CardDescription>{rows.length ? `${rows.length} jobb i senaste hämtningspasset.` : 'Starta ett hämtningspass för att fylla den här vyn.'}</CardDescription>
          </div>
          <div className="flex flex-col gap-2 sm:flex-row">
            <label className="relative">
              <span className="sr-only">Filtrera jobb</span>
              <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input value={needle} onChange={(event) => setNeedle(event.target.value)} placeholder="Roll, företag eller plats" className="w-full pl-9 sm:w-64" />
            </label>
            <Button variant="outline" disabled={!selected.size || queueMutation.isPending} onClick={() => queueMutation.mutate()}>
              {queueMutation.isPending ? <Loader2 className="animate-spin" /> : <ArrowUpRight />} Lägg i ansökningskö ({selected.size})
            </Button>
          </div>
        </CardHeader>
        <CardContent className="p-0">
          <div className="overflow-x-auto">
            <Table>
              <TableHeader><TableRow><TableHead className="w-10"><span className="sr-only">Välj</span></TableHead><TableHead>Jobb</TableHead><TableHead>Plats</TableHead><TableHead>Källa</TableHead><TableHead>Match</TableHead><TableHead>Bedömning</TableHead><TableHead>Underlag</TableHead></TableRow></TableHeader>
              <TableBody>
                {rows.map(({ job, assessment }) => {
                  const state = assessmentLabel(assessment?.decision);
                  const payload = object(assessment?.assessment);
                  const reasoning = typeof payload.reasoning === 'string' ? payload.reasoning : 'Bedömningen bearbetas.';
                  const selectable = assessment?.decision === 'SHORTLISTED';
                  return (
                    <TableRow key={job.id}>
                      <TableCell><input type="checkbox" className="size-4 accent-[var(--brand)]" disabled={!selectable} checked={selected.has(job.id)} onChange={() => setSelected((current) => { const next = new Set(current); if (next.has(job.id)) next.delete(job.id); else next.add(job.id); return next; })} aria-label={`Välj ${job.title}`} /></TableCell>
                      <TableCell><p className="font-medium">{job.title}</p><p className="text-xs text-muted-foreground">{job.company}</p></TableCell>
                      <TableCell className="text-muted-foreground">{job.location ?? '—'}</TableCell>
                      <TableCell className="text-muted-foreground">{job.source ?? '—'}</TableCell>
                      <TableCell className="font-mono font-medium">{percent(assessment?.score ?? job.score)}</TableCell>
                      <TableCell><Badge variant="outline" className={state.className}>{state.label}</Badge></TableCell>
                      <TableCell className="max-w-sm"><details><summary className="cursor-pointer text-xs font-medium">Visa evidens</summary><p className="mt-2 text-xs leading-5 text-muted-foreground">{reasoning}</p></details></TableCell>
                    </TableRow>
                  );
                })}
                {!detailQuery.isLoading && rows.length === 0 && <TableRow><TableCell colSpan={7} className="h-40 text-center text-muted-foreground">{needle ? 'Inga jobb matchar filtret.' : 'Inga bedömda jobb ännu.'}</TableCell></TableRow>}
              </TableBody>
            </Table>
          </div>
        </CardContent>
      </Card>

      <div className="flex items-center justify-between rounded-lg border border-border bg-muted/25 px-4 py-3 text-sm">
        <span className="text-muted-foreground">Ansökningskön innehåller {queueCount} aktiva jobb.</span>
        <Button variant="ghost" size="sm" render={<Link href="/autopilot/apply" />}>Öppna ansökningskön <ArrowUpRight /></Button>
      </div>
    </div>
  );
}
