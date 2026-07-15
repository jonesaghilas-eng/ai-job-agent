'use client';

export const dynamic = 'force-dynamic';

import Link from 'next/link';
import { useMemo, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  ArrowUpDown,
  Briefcase,
  FileCheck2,
  FileText,
  Loader2,
  MailCheck,
  Play,
  Search,
} from 'lucide-react';
import { useJobsInfinite, useProfile, type Job } from '@/lib/api';
import { cn } from '@/lib/utils';
import { PageHeader } from '@/components/ui/page-header';
import { ScoreRing } from '@/components/ui/score-ring';
import { EmptyState } from '@/components/ui/empty-state';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { Badge } from '@/components/ui/badge';
import { JobReportDialog } from '@/components/autopilot/job-report-dialog';
import { StatusPill } from './status-pill';
import { statusLabel, stripEmoji } from './utils';

type ResultFilter = 'ALL' | 'VERIFIED' | 'UNVERIFIED' | 'BLOCKED' | 'FAILED';
type SortMode = 'NEWEST' | 'SCORE' | 'COMPANY';

const FILTERS: Array<{ value: ResultFilter; label: string }> = [
  { value: 'ALL', label: 'Alla' },
  { value: 'VERIFIED', label: 'Verifierade' },
  { value: 'UNVERIFIED', label: 'Osäkra submit' },
  { value: 'BLOCKED', label: 'Hinder' },
  { value: 'FAILED', label: 'Misslyckade' },
];

function resultKind(job: Job): Exclude<ResultFilter, 'ALL'> | 'OTHER' {
  if (job.submission_verification === 'VERIFIED') return 'VERIFIED';
  if (job.status === 'SUBMIT_UNVERIFIED') return 'UNVERIFIED';
  if (['BLOCKED_HUMAN', 'NEEDS_HUMAN', 'WAITPOINT'].includes(job.status)) return 'BLOCKED';
  if (['FAILED', 'ERROR', 'DEADLETTER'].includes(job.status)) return 'FAILED';
  return 'OTHER';
}

function formatDate(value: string): string {
  return new Intl.DateTimeFormat('sv-SE', { dateStyle: 'short', timeStyle: 'short' }).format(new Date(value));
}

export default function ResultsPage() {
  const jobsQuery = useJobsInfinite();
  const profileQuery = useProfile();
  const queryClient = useQueryClient();
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<ResultFilter>('ALL');
  const [sort, setSort] = useState<SortMode>('NEWEST');
  const [reportJobId, setReportJobId] = useState<string | null>(null);
  const [verifying, setVerifying] = useState(false);

  const jobs = useMemo(() => jobsQuery.data?.pages.flatMap((page) => page.jobs) ?? [], [jobsQuery.data]);
  const totalJobs = jobsQuery.data?.pages[0]?.total ?? 0;
  const visibleJobs = useMemo(() => {
    const needle = search.trim().toLocaleLowerCase('sv');
    return jobs
      .filter((job) => filter === 'ALL' || resultKind(job) === filter)
      .filter((job) => !needle || `${job.title} ${job.company} ${job.location ?? ''}`.toLocaleLowerCase('sv').includes(needle))
      .sort((a, b) => {
        if (sort === 'SCORE') return (b.score ?? -1) - (a.score ?? -1);
        if (sort === 'COMPANY') return a.company.localeCompare(b.company, 'sv');
        return new Date(b.created_at).getTime() - new Date(a.created_at).getTime();
      });
  }, [filter, jobs, search, sort]);

  const counts = useMemo(() => ({
    verified: jobs.filter((job) => resultKind(job) === 'VERIFIED').length,
    unverified: jobs.filter((job) => resultKind(job) === 'UNVERIFIED').length,
    blocked: jobs.filter((job) => resultKind(job) === 'BLOCKED').length,
    failed: jobs.filter((job) => resultKind(job) === 'FAILED').length,
  }), [jobs]);

  const profile = profileQuery.data?.profile as { email?: string | null; gmail_email?: string | null } | undefined;

  async function verifyGmailConfirmations() {
    if (verifying) return;
    setVerifying(true);
    const toastId = toast.loading('Söker efter riktiga portal- och arbetsgivarkvitton…');
    try {
      const response = await fetch('/api/apply/verify-gmail', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ limit: 50 }),
      });
      const data = await response.json().catch(() => null) as {
        success?: boolean;
        error?: string;
        sweep?: { verified?: number; checked?: number; needsReconnect?: unknown[] };
      } | null;
      if (!response.ok || !data?.success) throw new Error(data?.error ?? 'Gmail-verifieringen misslyckades');
      const verified = data.sweep?.verified ?? 0;
      const reconnect = data.sweep?.needsReconnect?.length ?? 0;
      if (verified > 0) toast.success(`${verified} ansökan/ansökningar verifierades med riktigt kvitto.`, { id: toastId });
      else if (reconnect > 0) toast.warning('Gmail behöver kopplas om med läsbehörighet.', { id: toastId });
      else toast.info(`Inga nya kvitton hittades bland ${data.sweep?.checked ?? 0} kontrollerade.`, { id: toastId });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['jobs'] }),
        queryClient.invalidateQueries({ queryKey: ['autopilot-run'] }),
      ]);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Gmail-verifieringen misslyckades', { id: toastId });
    } finally {
      setVerifying(false);
    }
  }

  return (
    <div className="mx-auto max-w-[1440px] px-5 py-7 sm:px-7">
      <PageHeader
        eyebrow="Verifierad historik"
        title="Resultat"
        description="Varje rad bygger på verkliga jobb-, worker- och submit-events. Endast portal- eller arbetsgivarkvitton räknas som verifierade."
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {counts.unverified > 0 && (
              <Button variant="outline" disabled={verifying} onClick={verifyGmailConfirmations}>
                {verifying ? <Loader2 className="animate-spin" /> : <MailCheck />}
                Kontrollera kvitton ({counts.unverified})
              </Button>
            )}
            <Button render={<Link href="/autopilot" />}><Play /> Öppna Autopilot</Button>
          </div>
        }
      />

      <section className="mb-6 grid grid-cols-2 overflow-hidden rounded-lg border border-border bg-border sm:grid-cols-4">
        {[
          { label: 'Verifierade', value: counts.verified, className: 'text-emerald-700' },
          { label: 'Osäkra submit', value: counts.unverified, className: 'text-amber-700' },
          { label: 'Hinder', value: counts.blocked, className: 'text-orange-700' },
          { label: 'Misslyckade', value: counts.failed, className: 'text-destructive' },
        ].map((item) => (
          <div key={item.label} className="bg-background px-4 py-3">
            <p className="text-xs text-muted-foreground">{item.label}</p>
            <p className={cn('mt-1 text-xl font-semibold', item.className)}>{item.value}</p>
          </div>
        ))}
      </section>

      <div className="mb-3 flex flex-col gap-3 border-y border-border py-3 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex min-w-0 flex-1 flex-wrap gap-1">
          {FILTERS.map((item) => (
            <Button key={item.value} size="sm" variant={filter === item.value ? 'secondary' : 'ghost'} onClick={() => setFilter(item.value)}>
              {item.label}
            </Button>
          ))}
        </div>
        <div className="flex flex-col gap-2 sm:flex-row">
          <label className="relative min-w-64">
            <span className="sr-only">Sök resultat</span>
            <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Sök roll, företag eller plats" className="pl-9" />
          </label>
          <label>
            <span className="sr-only">Sortera resultat</span>
            <select value={sort} onChange={(event) => setSort(event.target.value as SortMode)} className="h-9 rounded-md border border-input bg-background px-3 text-sm">
              <option value="NEWEST">Senast tillagda</option>
              <option value="SCORE">Högst matchning</option>
              <option value="COMPANY">Företag A–Ö</option>
            </select>
          </label>
        </div>
      </div>

      {jobsQuery.isError ? (
        <EmptyState icon={FileCheck2} title="Resultaten kunde inte läsas" description="Databasen svarade inte. Kontrollera systemstatus och försök igen." />
      ) : jobsQuery.isLoading ? (
        <div className="space-y-1">{Array.from({ length: 8 }).map((_, index) => <Skeleton key={index} className="h-14 w-full rounded-md" />)}</div>
      ) : jobs.length === 0 ? (
        <EmptyState
          icon={FileCheck2}
          title="Inga jobb på det här kontot"
          description={`Inloggad som ${profile?.email ?? profile?.gmail_email ?? 'okänt konto'}. Profiler hålls helt separerade.`}
        />
      ) : (
        <div className="overflow-x-auto rounded-lg border border-border bg-card">
          <table className="w-full min-w-[900px] text-left text-sm">
            <thead className="bg-muted/60 text-xs text-muted-foreground">
              <tr>
                <th className="px-3 py-2 font-medium">Roll</th>
                <th className="px-3 py-2 font-medium">Plats</th>
                <th className="px-3 py-2 font-medium">Status</th>
                <th className="px-3 py-2 font-medium">Matchning</th>
                <th className="px-3 py-2 font-medium"><span className="inline-flex items-center gap-1">Tid <ArrowUpDown className="size-3" /></span></th>
                <th className="w-28 px-3 py-2 font-medium">Rapport</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {visibleJobs.map((job) => (
                <tr key={job.id} className="hover:bg-muted/35">
                  <td className="max-w-[32rem] px-3 py-2.5">
                    <p className="truncate font-medium">{stripEmoji(job.title)}</p>
                    <p className="mt-0.5 flex items-center gap-1.5 truncate text-xs text-muted-foreground"><Briefcase className="size-3.5 shrink-0" /> {stripEmoji(job.company)}</p>
                  </td>
                  <td className="px-3 py-2.5 text-muted-foreground">{job.location || '—'}</td>
                  <td className="px-3 py-2.5"><StatusPill status={job.status} label={statusLabel(job.status, job.submission_verification)} /></td>
                  <td className="px-3 py-2.5">{job.score == null ? <span className="text-muted-foreground">—</span> : <ScoreRing value={job.score} size={34} />}</td>
                  <td className="whitespace-nowrap px-3 py-2.5 text-xs text-muted-foreground">{formatDate(job.created_at)}</td>
                  <td className="px-3 py-2.5">
                    <Button size="sm" variant="outline" onClick={() => setReportJobId(job.id)}><FileText /> Rapport</Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {visibleJobs.length === 0 && <p className="px-4 py-10 text-center text-sm text-muted-foreground">Inga resultat matchar filtret.</p>}
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-3 py-4 text-sm text-muted-foreground">
        <p>Visar {visibleJobs.length} av {jobs.length} laddade jobb{totalJobs > jobs.length ? ` · ${totalJobs} totalt` : ''}.</p>
        {jobsQuery.hasNextPage && (
          <Button variant="outline" size="sm" disabled={jobsQuery.isFetchingNextPage} onClick={() => jobsQuery.fetchNextPage()}>
            {jobsQuery.isFetchingNextPage && <Loader2 className="animate-spin" />} Ladda fler
          </Button>
        )}
      </div>

      <JobReportDialog jobId={reportJobId} open={Boolean(reportJobId)} onOpenChange={(open) => { if (!open) setReportJobId(null); }} />
    </div>
  );
}
