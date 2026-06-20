'use client';

import { BarChart3 } from 'lucide-react';
import { useInsights } from '@/lib/api';
import { PageHeader } from '@/components/ui/page-header';
import { EmptyState } from '@/components/ui/empty-state';
import { Counter } from '@/components/ui/counter';
import { SimpleBar } from '@/components/charts';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';

const actionLabel = (a: string) =>
  ({ SCORE_JOB: 'Scoring', BUILD_STRATEGY: 'Strategy', GENERATE_COVER_LETTER: 'Cover letter', CRITIQUE_COVER_LETTER: 'Critique' } as Record<string, string>)[a] ?? a;

export default function InsightsPage() {
  const { data, isLoading, isError } = useInsights();
  const ins = data?.insights;

  return (
    <div className="mx-auto max-w-5xl px-5 py-10 sm:px-8">
      <PageHeader
        eyebrow="Transparency"
        title="Insights"
        description="What the agent actually did — every model call, latency and score, audited."
      />

      {isError ? (
        <EmptyState icon={BarChart3} title="Couldn't load insights" description="Please try again in a moment." />
      ) : isLoading ? (
        <div className="space-y-6">
          <Skeleton className="h-28 w-full" />
          <Skeleton className="h-64 w-full" />
        </div>
      ) : !ins || ins.totalCalls === 0 ? (
        <EmptyState icon={BarChart3} title="No AI activity yet" description="Run the agent to generate audited insights." />
      ) : (
        <div className="space-y-8">
          <div className="grid grid-cols-2 gap-y-7 rounded-xl border border-border bg-card px-6 py-7 sm:grid-cols-3 sm:gap-x-6">
            <Metric label="AI calls" value={ins.totalCalls} />
            <Metric label="Avg latency" value={ins.avgLatencyMs} suffix=" ms" className="sm:border-l sm:border-border sm:pl-6" />
            <Metric label="Models used" value={ins.byModel.length} className="sm:border-l sm:border-border sm:pl-6" />
          </div>

          <Card>
            <CardHeader>
              <CardTitle className="text-[13px] font-medium uppercase tracking-[0.12em] text-muted-foreground">
                Match-score distribution
              </CardTitle>
            </CardHeader>
            <CardContent>
              <SimpleBar data={ins.scoreDistribution} />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-[13px] font-medium uppercase tracking-[0.12em] text-muted-foreground">
                Calls by step
              </CardTitle>
            </CardHeader>
            <CardContent>
              <ul className="divide-y divide-border">
                {ins.byAction.map((a) => (
                  <li key={a.action} className="flex items-center justify-between py-3 text-sm">
                    <span className="font-medium">{actionLabel(a.action)}</span>
                    <span className="tabular-nums text-muted-foreground">{a.count} calls · {a.avgLatencyMs} ms avg</span>
                  </li>
                ))}
              </ul>
            </CardContent>
          </Card>
        </div>
      )}
    </div>
  );
}

function Metric({ label, value, suffix, className }: { label: string; value: number; suffix?: string; className?: string }) {
  return (
    <div className={className}>
      <div className="font-display text-4xl tabular-nums">
        <Counter value={value} />{suffix}
      </div>
      <div className="mt-2 text-[11px] font-medium uppercase tracking-[0.14em] text-muted-foreground">{label}</div>
    </div>
  );
}
