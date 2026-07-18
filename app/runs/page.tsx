'use client';

import { History } from 'lucide-react';
import { useRuns, type Run } from '@/lib/api';
import { PageHeader } from '@/components/ui/page-header';
import { EmptyState } from '@/components/ui/empty-state';
import { Badge } from '@/components/ui/badge';
import { Skeleton } from '@/components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';

const RUN_STATUS_LABEL: Record<string, string> = {
  PLANNING: 'Planerar',
  RUNNING: 'Arbetar',
  PAUSED: 'Pausad',
  COMPLETED: 'Slutförd',
  CANCELLED: 'Avslutad',
  FAILED: 'Misslyckades',
  FAILED_SYSTEM: 'Systemfel',
};

function runStatusLabel(status: string) {
  return RUN_STATUS_LABEL[status] ?? status.toLowerCase().replaceAll('_', ' ');
}

function duration(run: Run) {
  if (!run.ended_at) return run.status === 'RUNNING' ? 'pågår…' : '—';
  const ms = new Date(run.ended_at).getTime() - new Date(run.started_at).getTime();
  if (ms < 1000) return '<1s';
  if (ms < 60000) return `${Math.round(ms / 1000)}s`;
  return `${Math.round(ms / 60000)}m`;
}

function variant(s: string): 'default' | 'secondary' | 'destructive' | 'outline' {
  if (s === 'RUNNING' || s === 'PLANNING') return 'default';
  if (s === 'COMPLETED') return 'secondary';
  if (s === 'FAILED' || s === 'FAILED_SYSTEM' || s === 'CANCELLED') return 'destructive';
  return 'outline';
}

const shortModel = (m?: string | null) => (m ? m.split('/').pop()! : '—');

export default function RunsPage() {
  const { data, isLoading, isError } = useRuns();
  const runs = data?.runs ?? [];

  return (
    <div className="mx-auto max-w-5xl px-5 py-7 sm:px-7">
      <PageHeader eyebrow="Aktivitet" title="Historik" description="Varje agentkörning, med modell, tidsåtgång och resultat." />

      {isError ? (
        <EmptyState icon={History} title="Kunde inte läsa historiken" description="Försök igen om en stund." />
      ) : isLoading ? (
        <div className="space-y-2">
          {Array.from({ length: 5 }).map((_, i) => <Skeleton key={i} className="h-14 w-full" />)}
        </div>
      ) : runs.length === 0 ? (
        <EmptyState icon={History} title="Ingen historik ännu" description="Starta agenten för att skapa den första körningen." />
      ) : (
        <div className="overflow-hidden rounded-xl border border-border bg-card">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Status</TableHead>
                <TableHead>Startad</TableHead>
                <TableHead>Tid</TableHead>
                <TableHead>Modell</TableHead>
                <TableHead>Instruktion</TableHead>
                <TableHead className="text-right">Hittade</TableHead>
                <TableHead className="text-right">Poängsatta</TableHead>
                <TableHead className="text-right">Utkast</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {runs.map((run) => (
                <TableRow key={run.id}>
                  <TableCell>
                    <Badge variant={variant(run.status)} title={run.status}>{runStatusLabel(run.status)}</Badge>
                  </TableCell>
                  <TableCell className="text-sm text-muted-foreground">
                    {new Date(run.started_at).toLocaleString('sv-SE', { dateStyle: 'medium', timeStyle: 'short' })}
                  </TableCell>
                  <TableCell className="text-sm tabular-nums text-muted-foreground">{duration(run)}</TableCell>
                  <TableCell className="text-xs text-muted-foreground">{shortModel(run.letter_model)}</TableCell>
                  <TableCell className="max-w-[16rem] truncate text-sm text-muted-foreground" title={run.instructions ?? undefined}>
                    {run.instructions || '—'}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">{run.jobs_fetched}</TableCell>
                  <TableCell className="text-right tabular-nums">{run.jobs_scored}</TableCell>
                  <TableCell className="text-right tabular-nums">{run.jobs_ranked}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </div>
  );
}
