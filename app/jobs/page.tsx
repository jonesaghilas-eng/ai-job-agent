'use client';

import { useState } from 'react';
import { Briefcase } from 'lucide-react';
import { useJobs, useBudget } from '@/lib/api';
import { PageHeader } from '@/components/ui/page-header';
import { EmptyState } from '@/components/ui/empty-state';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';

export default function JobsPage() {
  const { data, isLoading, isError } = useJobs();
  const { data: budgetData } = useBudget();
  const [q, setQ] = useState('');

  const jobs = (data?.jobs ?? []).filter((j) => {
    const s = `${j.title} ${j.company} ${j.location ?? ''} ${j.status}`.toLowerCase();
    return s.includes(q.toLowerCase());
  });
  const budget = budgetData?.budget;

  return (
    <div className="mx-auto max-w-4xl px-5 py-10 sm:px-8">
      <PageHeader
        eyebrow="Sourced"
        title="Job board"
        description="Every role the agent has sourced. Search, scan scores, and open the posting."
      />

      {budget && (
        <div className="mb-5 flex items-center gap-2 rounded-lg border border-border bg-card px-4 py-2.5 text-sm">
          <span className="text-muted-foreground">Today&apos;s AI spend</span>
          <span className="font-medium">${budget.dayUsd.toFixed(3)}</span>
          {budget.dayCap > 0 && <span className="text-muted-foreground">/ ${budget.dayCap.toFixed(2)} cap</span>}
        </div>
      )}

      {isError ? (
        <EmptyState icon={Briefcase} title="Couldn't load jobs" description="Please try again in a moment." />
      ) : isLoading ? (
        <div className="space-y-2">{Array.from({ length: 5 }).map((_, i) => <Skeleton key={i} className="h-16 w-full" />)}</div>
      ) : (
        <>
          <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search roles, companies, locations…" className="mb-4" />
          {jobs.length === 0 ? (
            <EmptyState icon={Briefcase} title="No jobs yet" description="Add an API key + CV and run the agent to source roles." />
          ) : (
            <ul className="space-y-2">
              {jobs.map((j) => (
                <li key={j.id} className="flex items-center justify-between gap-4 rounded-xl border border-border bg-card p-4">
                  <div className="min-w-0">
                    <a href={j.url} target="_blank" rel="noopener noreferrer" className="font-medium text-foreground hover:underline">
                      {j.title}
                    </a>
                    <p className="truncate text-sm text-muted-foreground">
                      {j.company}{j.location ? ` · ${j.location}` : ''}{j.apply_method ? ` · ${j.apply_method}` : ''}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    {typeof j.score === 'number' && <span className="text-sm tabular-nums text-muted-foreground">{Math.round(j.score * 100)}%</span>}
                    <Badge variant="outline">{j.status}</Badge>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </div>
  );
}
