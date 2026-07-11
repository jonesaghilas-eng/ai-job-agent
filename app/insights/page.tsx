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
  ({ SCORE_JOB: 'Poängsättning', BUILD_STRATEGY: 'Strategi', GENERATE_COVER_LETTER: 'Personligt brev', CRITIQUE_COVER_LETTER: 'Kvalitetskontroll' } as Record<string, string>)[a] ?? a;

export default function InsightsPage() {
  const { data, isLoading, isError } = useInsights();
  const ins = data?.insights;

  return (
    <div className="mx-auto max-w-5xl px-5 py-7 sm:px-7">
      <PageHeader
        eyebrow="Transparens"
        title="Insikter"
        description="Modellanrop, svarstid och poängsättning från verkliga körningar."
      />

      {isError ? (
        <EmptyState icon={BarChart3} title="Kunde inte läsa insikter" description="Försök igen om en stund." />
      ) : isLoading ? (
        <div className="space-y-6">
          <Skeleton className="h-28 w-full" />
          <Skeleton className="h-64 w-full" />
        </div>
      ) : !ins || ins.totalCalls === 0 ? (
        <EmptyState icon={BarChart3} title="Ingen AI-aktivitet ännu" description="Kör agenten för att skapa mätbar historik." />
      ) : (
        <div className="space-y-8">
          <div className="grid grid-cols-2 gap-y-7 rounded-xl border border-border bg-card px-6 py-7 sm:grid-cols-3 sm:gap-x-6">
            <Metric label="AI-anrop" value={ins.totalCalls} />
            <Metric label="Svarstid i snitt" value={ins.avgLatencyMs} suffix=" ms" className="sm:border-l sm:border-border sm:pl-6" />
            <Metric label="Modeller använda" value={ins.byModel.length} className="sm:border-l sm:border-border sm:pl-6" />
          </div>

          <Card>
            <CardHeader>
              <CardTitle className="text-[13px] font-medium uppercase tracking-[0.12em] text-muted-foreground">
                Fördelning av matchpoäng
              </CardTitle>
            </CardHeader>
            <CardContent>
              <SimpleBar data={ins.scoreDistribution} />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-[13px] font-medium uppercase tracking-[0.12em] text-muted-foreground">
                Anrop per steg
              </CardTitle>
            </CardHeader>
            <CardContent>
              <ul className="divide-y divide-border">
                {ins.byAction.map((a) => (
                  <li key={a.action} className="flex items-center justify-between py-3 text-sm">
                    <span className="font-medium">{actionLabel(a.action)}</span>
                    <span className="tabular-nums text-muted-foreground">{a.count} anrop · {a.avgLatencyMs} ms i snitt</span>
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
