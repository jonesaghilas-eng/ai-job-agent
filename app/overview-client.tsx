'use client';

import { useRouter } from 'next/navigation';
import { useEffect } from 'react';
import Link from 'next/link';
import { KeyRound, ArrowUpRight, Inbox, Briefcase, MapPin } from 'lucide-react';
import { useJobs, useRuns, useKeys, useProfile, type Job, type Run } from '@/lib/api';
import { PageHeader } from '@/components/ui/page-header';
import { Counter } from '@/components/ui/counter';
import { EmptyState } from '@/components/ui/empty-state';
import { ScoreRing } from '@/components/ui/score-ring';
import { TrendArea } from '@/components/charts';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';

function statusOf(jobs: Job[], match: string[]) {
  return jobs.filter((j) => match.includes(j.status)).length;
}

function buildTrend(jobs: Job[]) {
  const days = 14;
  const today = new Date();
  const out: { label: string; value: number }[] = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(today);
    d.setDate(today.getDate() - i);
    const key = d.toISOString().slice(0, 10);
    const label = d.toLocaleDateString('sv-SE', { day: 'numeric', month: 'short' });
    const value = jobs.filter((j) => j.created_at?.slice(0, 10) === key).length;
    out.push({ label, value });
  }
  return out;
}

const runTone: Record<string, string> = {
  COMPLETED: 'text-brand',
  RUNNING: 'text-brand',
  PARTIAL: 'text-muted-foreground',
  FAILED: 'text-destructive',
};

export function Overview({ initialJobs, initialRuns, initialHasKey }: {
  initialJobs?: Job[];
  initialRuns?: Run[];
  initialHasKey?: boolean;
}) {
  const router = useRouter();
  const jobsQ = useJobs();
  const runsQ = useRuns();
  const keysQ = useKeys();
  const profileQ = useProfile();

  const jobs = jobsQ.data?.jobs ?? initialJobs ?? [];
  const runs = runsQ.data?.runs ?? initialRuns ?? [];
  const hasActiveKey = keysQ.data?.keys.some((k) => k.is_active) ?? initialHasKey;
  const loading = !initialJobs && (jobsQ.isLoading || profileQ.isLoading);

  useEffect(() => {
    if (profileQ.isSuccess) {
      const profileData = profileQ.data as { profile?: { preferences?: { queries?: unknown } } } | undefined;
      const prefs = profileData?.profile?.preferences ?? {};
      const queries = Array.isArray(prefs.queries) ? prefs.queries : [];
      if (queries.length === 0) {
        router.replace('/onboarding');
      }
    }
  }, [profileQ.isSuccess, profileQ.data, router]);

  const metrics = [
    { label: 'Hittade jobb', value: jobs.length },
    { label: 'Klara för ansökan', value: statusOf(jobs, ['DRAFTED']) },
    { label: 'Verifierat skickade', value: statusOf(jobs, ['APPLIED']) },
    { label: 'Avslutade', value: statusOf(jobs, ['REJECTED', 'DISCARDED']) },
  ];
  const queue = jobs.filter((j) => j.status === 'DRAFTED').slice(0, 5);

  if (jobsQ.isError) {
    return (
      <div className="mx-auto max-w-6xl px-5 py-7 sm:px-7">
        <PageHeader eyebrow="Agent" title="Översikt" description="Pipeline, aktivitet och nästa steg på ett ställe." />
        <EmptyState icon={Inbox} title="Kunde inte läsa översikten" description="Försök igen om en stund." />
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-6xl px-5 py-7 sm:px-7">
      <PageHeader
        eyebrow="Agent"
        title="Översikt"
        description="Pipeline, aktivitet och nästa steg på ett ställe."
        actions={
          <span className="hidden items-center gap-2 text-xs font-medium uppercase tracking-[0.14em] text-muted-foreground sm:flex">
            <span className="pulse-dot size-1.5 rounded-full bg-brand" aria-hidden="true" />
            Online
          </span>
        }
      />

      {keysQ.isSuccess && !hasActiveKey && (
        <Link
          href="/settings"
          className="mb-8 flex items-center gap-3 rounded-lg border border-border bg-card px-4 py-3 text-sm transition-colors hover:bg-accent/50"
        >
          <KeyRound className="size-4 shrink-0 text-brand" aria-hidden="true" />
          <span className="flex-1">Lägg till en API-nyckel så agenten kan poängsätta jobb och skriva brev.</span>
          <span className="inline-flex shrink-0 items-center gap-1 font-medium text-brand">
            Inställningar <ArrowUpRight className="size-4" aria-hidden="true" />
          </span>
        </Link>
      )}

      {/* KPIs */}
      <div className="mb-10 grid grid-cols-2 gap-y-7 rounded-xl border border-border bg-card px-6 py-7 sm:grid-cols-4 sm:gap-x-6">
        {metrics.map((m, i) => (
          <div key={m.label} className={i > 0 ? 'sm:border-l sm:border-border sm:pl-6' : ''}>
            <div className="font-display text-4xl tabular-nums sm:text-5xl">
              {loading ? '—' : <Counter value={m.value} />}
            </div>
            <div className="mt-2 text-[11px] font-medium uppercase tracking-[0.14em] text-muted-foreground">
              {m.label}
            </div>
          </div>
        ))}
      </div>

      {/* Trend */}
      <Card className="mb-8">
        <CardHeader>
          <CardTitle className="text-[13px] font-medium uppercase tracking-[0.12em] text-muted-foreground">
            Hittade jobb · senaste 14 dagarna
          </CardTitle>
        </CardHeader>
        <CardContent>
          {loading ? <Skeleton className="h-[220px] w-full" /> : <TrendArea data={buildTrend(jobs)} />}
        </CardContent>
      </Card>

      <div className="grid gap-8 lg:grid-cols-2">
        {/* Review queue */}
        <section>
          <div className="mb-3 flex items-baseline justify-between">
            <h2 className="font-display text-2xl">Redo att granska</h2>
            <Link href="/applications" className="text-sm text-brand hover:underline">
              Alla ansökningar
            </Link>
          </div>
          {loading ? (
            <div className="space-y-2">
              <Skeleton className="h-16 w-full" />
              <Skeleton className="h-16 w-full" />
            </div>
          ) : queue.length === 0 ? (
            <EmptyState icon={Inbox} title="Inget att granska" description="Kör agenten för att hitta och förbereda ansökningar." />
          ) : (
            <ul className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
              {queue.map((job) => (
                <li key={job.id}>
                  <Link href="/applications" className="flex items-center gap-4 px-4 py-3.5 transition-colors hover:bg-accent/50">
                    {job.score !== null && <ScoreRing value={job.score} size={36} />}
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-medium">{job.title}</p>
                      <p className="mt-0.5 flex items-center gap-1.5 truncate text-xs text-muted-foreground">
                        <Briefcase className="size-3.5 shrink-0" aria-hidden="true" />
                        {job.company}
                        {job.location && (
                          <>
                            <span aria-hidden="true">·</span>
                            <MapPin className="size-3.5 shrink-0" aria-hidden="true" />
                            {job.location}
                          </>
                        )}
                      </p>
                    </div>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </section>

        {/* Recent runs */}
        <section>
          <div className="mb-3 flex items-baseline justify-between">
            <h2 className="font-display text-2xl">Senaste körningar</h2>
            <Link href="/runs" className="text-sm text-brand hover:underline">
              Hela historiken
            </Link>
          </div>
          {runsQ.isLoading ? (
            <div className="space-y-2">
              <Skeleton className="h-14 w-full" />
              <Skeleton className="h-14 w-full" />
            </div>
          ) : runs.length === 0 ? (
            <EmptyState icon={Inbox} title="Inga körningar ännu" />
          ) : (
            <ul className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
              {runs.slice(0, 5).map((run) => (
                <li key={run.id} className="flex items-center justify-between gap-3 px-4 py-3.5">
                  <div className="min-w-0">
                    <p className={`text-sm font-medium ${runTone[run.status] ?? 'text-foreground'}`}>{run.status}</p>
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      {run.started_at ? new Date(run.started_at).toLocaleString('sv-SE', { dateStyle: 'medium', timeStyle: 'short' }) : '—'}
                    </p>
                  </div>
                  <p className="shrink-0 text-xs tabular-nums text-muted-foreground">
                    {run.jobs_fetched} hittade · {run.jobs_ranked} utkast
                  </p>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
}
