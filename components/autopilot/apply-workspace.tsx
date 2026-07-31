'use client';

import Link from 'next/link';
import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowUpRight,
  CheckCircle2,
  Clock3,
  FileCheck2,
  Loader2,
  PauseCircle,
  ShieldCheck,
  Trash2,
  WalletCards,
} from 'lucide-react';
import { toast } from 'sonner';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { StatusPill } from '@/app/applications/status-pill';
import {
  api,
  commandHeaders,
  friendlyError,
  object,
  type AutomationSession,
  type QueueItem,
  type RunDetail,
  type RunRow,
} from './contracts';
import { cn } from '@/lib/utils';
import { SESSION_DURATIONS } from '@/lib/model-lock';

const ACTIVE = new Set(['CREATED', 'RUNNING', 'PAUSED', 'INTERRUPTED']);

function readinessLabel(item: QueueItem): string {
  const readiness = object(item.readiness);
  const reasons = Array.isArray(readiness.reasons) ? readiness.reasons.filter((reason): reason is string => typeof reason === 'string') : [];
  return reasons.length ? reasons.join(', ') : readiness.eligibility === 'PASS' ? 'Verifierad och redo' : 'Inväntar kontroll';
}

export function ApplyWorkspace() {
  const queryClient = useQueryClient();
  const [duration, setDuration] = useState(60);
  const sessionsQuery = useQuery({
    queryKey: ['automation-sessions'],
    queryFn: () => api<{ success: true; sessions: AutomationSession[] }>('/api/v1/automation-sessions?limit=20'),
    refetchInterval: 4_000,
  });
  const queueQuery = useQuery({
    queryKey: ['application-queue'],
    queryFn: () => api<{ success: true; items: QueueItem[] }>('/api/v1/application-queue'),
    refetchInterval: 4_000,
  });
  const runsQuery = useQuery({
    queryKey: ['autopilot-runs', 'APPLICATION'],
    queryFn: () => api<{ success: true; runs: RunRow[] }>('/api/v1/autopilot-runs?runType=APPLICATION&limit=20'),
    refetchInterval: 4_000,
  });
  const policyQuery = useQuery({
    queryKey: ['autonomy-policy'],
    queryFn: () => api<{ success: true; policy: { enabled: boolean; paused: boolean; mode: string; maxDailySubmits: number; budgets: { dayUsd: number; missionUsd: number; visionUsd: number } } }>('/api/v1/autonomy/policy'),
  });
  const readinessQuery = useQuery({
    queryKey: ['autonomy-readiness'],
    queryFn: () => api<{ success: true; readiness: { globalPaused: boolean; profileProgress: number; blockers: string[]; capabilities: { applyPrepareReady: boolean } } }>('/api/v1/autonomy/readiness'),
  });

  const sessions = sessionsQuery.data?.sessions ?? [];
  const activeSession = sessions.find((session) => ACTIVE.has(session.status)) ?? null;
  const runs = runsQuery.data?.runs ?? [];
  const selectedRun = runs.find((run) => ['PLANNING', 'RUNNING', 'PAUSED'].includes(run.status)) ?? runs[0] ?? null;
  const detailQuery = useQuery({
    queryKey: ['autopilot-run', 'APPLICATION', selectedRun?.id],
    queryFn: () => api<{ success: true; run: RunDetail }>(`/api/v1/autopilot-runs/${selectedRun?.id}`),
    enabled: Boolean(selectedRun?.id),
    refetchInterval: selectedRun && ['PLANNING', 'RUNNING'].includes(selectedRun.status) ? 3_000 : false,
  });
  const run = detailQuery.data?.run ?? null;
  const queue = queueQuery.data?.items ?? [];
  const policy = policyQuery.data?.policy;
  const readiness = readinessQuery.data?.readiness;
  const ready = queue.filter((item) => item.status === 'QUEUED');
  const blockers = queue.filter((item) => ['NEEDS_REVIEW', 'BLOCKED_HUMAN', 'POSSIBLY_COMMITTED'].includes(item.status));
  const verified = queue.filter((item) => item.status === 'VERIFIED');
  const activeTasks = useMemo(() => run?.applyRuns.flatMap((applyRun) => applyRun.tasks) ?? [], [run]);

  const startMutation = useMutation({
    mutationFn: () => api<{ success: true; session: AutomationSession }>('/api/v1/commands', {
      method: 'POST',
      headers: commandHeaders(),
      body: JSON.stringify({ command: 'RUN_SESSION', payload: { mode: 'APPLY', durationMinutes: duration } }),
    }),
    onSuccess: async () => {
      toast.success('Ansökningspasset startade');
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['automation-sessions'] }),
        queryClient.invalidateQueries({ queryKey: ['autopilot-runs', 'APPLICATION'] }),
        queryClient.invalidateQueries({ queryKey: ['application-queue'] }),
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

  const removeMutation = useMutation({
    mutationFn: (itemId: string) => api('/api/v1/application-queue', {
      method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ itemId }),
    }),
    onSuccess: async () => queryClient.invalidateQueries({ queryKey: ['application-queue'] }),
    onError: (error) => toast.error(friendlyError(error)),
  });

  return (
    <div className="space-y-4">
      {readiness?.globalPaused && <Alert variant="warning"><AlertTitle>Global säkerhetspaus är aktiv</AlertTitle><AlertDescription>Kön är bevarad, men ingen browsermotor eller extern sidoeffekt får starta.</AlertDescription></Alert>}
      {readiness && !readiness.capabilities.applyPrepareReady && <Alert><AlertTitle>Apply-profilen är inte färdig</AlertTitle><AlertDescription>{readiness.blockers.slice(0, 3).join(' · ')} <Link href="/onboarding" className="font-medium underline">Slutför onboarding</Link>.</AlertDescription></Alert>}
      <Card className="overflow-hidden border-primary/15 bg-gradient-to-br from-card via-card to-primary/[0.035]">
        <CardContent className="grid gap-5 p-5 lg:grid-cols-[minmax(0,1fr)_auto] lg:items-center">
          <div>
            <div className="flex items-center gap-2"><FileCheck2 className="size-5 text-primary" /><h2 className="text-lg font-semibold">Nexus Apply</h2>{activeSession?.mode === 'APPLY' ? <Badge>Arbetar</Badge> : null}</div>
            <p className="mt-2 max-w-2xl text-sm leading-6 text-muted-foreground">Bearbetar endast jobb som du eller ett godkänt Fetch-pass har lagt i kön. Formulär förbereds även i granskningsläge; slutsubmit styrs separat.</p>
            <div className="mt-4 flex flex-wrap gap-2 text-xs text-muted-foreground">
              <span className="inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1.5"><ShieldCheck className="size-3.5" /> Läge {policy?.mode ?? 'REVIEW_EACH'}</span>
              <span className="inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1.5"><WalletCards className="size-3.5" /> ${policy?.budgets.missionUsd.toFixed(2) ?? '0.01'} per pass</span>
              <span className="inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1.5"><CheckCircle2 className="size-3.5" /> Max {policy?.maxDailySubmits ?? 3} verifierade/dag</span>
              <span className="inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1.5"><FileCheck2 className="size-3.5" /> {ready.length} redo</span>
            </div>
          </div>
          <div className="min-w-72 space-y-3 rounded-lg border border-border bg-background/80 p-3 shadow-sm">
            <div className="flex items-center justify-between gap-3"><span className="inline-flex items-center gap-1.5 text-sm font-medium"><Clock3 className="size-4" /> Körtid</span><div className="flex rounded-md border p-0.5">{SESSION_DURATIONS.map((minutes) => <button key={minutes} type="button" disabled={Boolean(activeSession)} onClick={() => setDuration(minutes)} className={cn('rounded px-2 py-1 text-xs', duration === minutes ? 'bg-primary text-primary-foreground' : 'text-muted-foreground')}>{minutes}m</button>)}</div></div>
            {activeSession ? (
              <div className="grid grid-cols-2 gap-2">
                <Button variant="outline" onClick={() => sessionAction.mutate({ id: activeSession.id, action: activeSession.status === 'PAUSED' ? 'RESUME' : 'PAUSE' })}><PauseCircle /> {activeSession.status === 'PAUSED' ? 'Fortsätt' : 'Pausa pass'}</Button>
                <Button variant="destructive" onClick={() => sessionAction.mutate({ id: activeSession.id, action: 'CANCEL' })}>Avsluta</Button>
              </div>
            ) : (
              <Button className="w-full" disabled={!ready.length || startMutation.isPending || !policy?.enabled || policy.paused || readiness?.globalPaused || !readiness?.capabilities.applyPrepareReady} onClick={() => startMutation.mutate()}>{startMutation.isPending ? <Loader2 className="animate-spin" /> : <FileCheck2 />} Starta ansökningspass</Button>
            )}
          </div>
        </CardContent>
      </Card>

      {blockers.length > 0 && (
        <Alert variant="warning">
          <AlertTitle>{blockers.length} jobb behöver uppmärksamhet</AlertTitle>
          <AlertDescription>De är isolerade från resten av kön. Öppna respektive rapport eller väntpunkt för att svara säkert.</AlertDescription>
        </Alert>
      )}

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_20rem]">
        <Card>
          <CardHeader><CardTitle>Beständig ansökningskö</CardTitle><CardDescription>Kön överlever reload och omstart. Endast rader märkta Redo tas av ett nytt pass.</CardDescription></CardHeader>
          <CardContent className="p-0">
            <div className="overflow-x-auto">
              <Table>
                <TableHeader><TableRow><TableHead className="w-12">#</TableHead><TableHead>Jobb</TableHead><TableHead>Match</TableHead><TableHead>Readiness</TableHead><TableHead>Status</TableHead><TableHead className="text-right">Åtgärd</TableHead></TableRow></TableHeader>
                <TableBody>
                  {queue.map((item, index) => (
                    <TableRow key={item.id}>
                      <TableCell className="font-mono text-xs text-muted-foreground">{String(index + 1).padStart(2, '0')}</TableCell>
                      <TableCell><p className="font-medium">{item.job?.title ?? item.job_id}</p><p className="text-xs text-muted-foreground">{item.job?.company ?? '—'} · {item.job?.location ?? 'Plats saknas'}</p></TableCell>
                      <TableCell className="font-mono">{item.assessment ? Math.round(item.assessment.score * 100) : '—'}</TableCell>
                      <TableCell className="max-w-72 text-xs text-muted-foreground">{readinessLabel(item)}</TableCell>
                      <TableCell><StatusPill status={item.status} /></TableCell>
                      <TableCell className="text-right">
                        {['QUEUED', 'NEEDS_REVIEW', 'FAILED', 'CANCELLED'].includes(item.status) ? <Button variant="ghost" size="icon-sm" aria-label={`Ta bort ${item.job?.title ?? 'jobb'}`} onClick={() => removeMutation.mutate(item.id)}><Trash2 /></Button> : <Button variant="ghost" size="sm" render={<Link href={`/applications/${item.job_id}`} />}>Rapport <ArrowUpRight /></Button>}
                      </TableCell>
                    </TableRow>
                  ))}
                  {!queueQuery.isLoading && queue.length === 0 && <TableRow><TableCell colSpan={6} className="h-40 text-center"><p className="font-medium">Kön är tom</p><p className="mt-1 text-sm text-muted-foreground">Hämta och granska jobb först.</p><Button className="mt-3" variant="outline" render={<Link href="/autopilot/fetch" />}>Gå till Nexus Fetch</Button></TableCell></TableRow>}
                </TableBody>
              </Table>
            </div>
          </CardContent>
        </Card>

        <div className="space-y-4">
          <Card><CardHeader><CardTitle className="text-base">Passöversikt</CardTitle></CardHeader><CardContent className="space-y-3 text-sm"><div className="flex justify-between"><span className="text-muted-foreground">Redo</span><strong>{ready.length}</strong></div><div className="flex justify-between"><span className="text-muted-foreground">Behöver granskas</span><strong>{blockers.length}</strong></div><div className="flex justify-between"><span className="text-muted-foreground">Verifierat skickade</span><strong>{verified.length}</strong></div><div className="flex justify-between"><span className="text-muted-foreground">Aktiva browsertasks</span><strong>{activeTasks.filter((task) => ['PREPARING', 'BROWSER_RUNNING'].includes(task.status)).length}</strong></div></CardContent></Card>
          <Card><CardHeader><CardTitle className="text-base">Motorordning</CardTitle><CardDescription>En browser och en motor åt gången.</CardDescription></CardHeader><CardContent><ol className="space-y-2 text-sm">{['1. Playwright', '2. Stagehand prepare', '3. Skyvern vision'].map((label) => <li key={label} className="rounded-md border px-3 py-2">{label}</li>)}</ol></CardContent></Card>
        </div>
      </div>
    </div>
  );
}
