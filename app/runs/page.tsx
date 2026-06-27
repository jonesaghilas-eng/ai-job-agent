'use client';

import { History } from 'lucide-react';
import { useRuns, type Run } from '@/lib/api';
import { PageHeader } from '@/components/ui/page-header';
import { EmptyState } from '@/components/ui/empty-state';
import { Badge } from '@/components/ui/badge';
import { Skeleton } from '@/components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';

function duration(run: Run) {
  if (!run.ended_at) return run.status === 'RUNNING' ? 'running…' : '—';
  const ms = new Date(run.ended_at).getTime() - new Date(run.started_at).getTime();
  if (ms < 1000) return '<1s';
  if (ms < 60000) return `${Math.round(ms / 1000)}s`;
  return `${Math.round(ms / 60000)}m`;
}

const variant = (s: string): 'default' | 'secondary' | 'destructive' | 'outline' =>
  s === 'COMPLETED' || s === 'RUNNING' ? 'default' : s === 'FAILED' ? 'destructive' : 'secondary';

const shortModel = (m?: string | null) => (m ? m.split('/').pop()! : '—');

export default function RunsPage() {
  const { data, isLoading, isError } = useRuns();
  const runs = data?.runs ?? [];

  return (
    <div className="mx-auto max-w-5xl px-5 py-10 sm:px-8">
      <PageHeader eyebrow="Activity" title="Runs" description="Every agent sweep — durable, resumable, audited." />

      {isError ? (
        <EmptyState icon={History} title="Couldn't load runs" description="Please try again in a moment." />
      ) : isLoading ? (
        <div className="space-y-2">
          {Array.from({ length: 5 }).map((_, i) => <Skeleton key={i} className="h-14 w-full" />)}
        </div>
      ) : runs.length === 0 ? (
        <EmptyState icon={History} title="No runs yet" description="Trigger a run to see history here." />
      ) : (
        <div className="overflow-hidden rounded-xl border border-border bg-card">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Status</TableHead>
                <TableHead>Started</TableHead>
                <TableHead>Duration</TableHead>
                <TableHead>Model</TableHead>
                <TableHead>Instruction</TableHead>
                <TableHead className="text-right">Sourced</TableHead>
                <TableHead className="text-right">Scored</TableHead>
                <TableHead className="text-right">Drafted</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {runs.map((run) => (
                <TableRow key={run.id}>
                  <TableCell><Badge variant={variant(run.status)}>{run.status.toLowerCase()}</Badge></TableCell>
                  <TableCell className="text-sm text-muted-foreground">
                    {new Date(run.started_at).toLocaleString('en', { dateStyle: 'medium', timeStyle: 'short' })}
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
