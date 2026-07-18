'use client';

import { BarChart3, Activity, Clock, Layers } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { useInsights } from '@/lib/api';
import { PageHeader } from '@/components/ui/page-header';
import { EmptyState } from '@/components/ui/empty-state';
import { Counter } from '@/components/ui/counter';
import { SimpleBar } from '@/components/charts';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Table, TableBody, TableCell, TableRow } from '@/components/ui/table';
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
          <Card>
            <CardContent className="grid grid-cols-1 divide-y divide-border p-0 sm:grid-cols-3 sm:divide-x sm:divide-y-0">
              <Metric label="AI-anrop" value={ins.totalCalls} icon={Activity} />
              <Metric label="Svarstid i snitt" value={ins.avgLatencyMs} suffix=" ms" icon={Clock} />
              <Metric label="Modeller använda" value={ins.byModel.length} icon={Layers} />
            </CardContent>
          </Card>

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
              <Table>
                <TableBody>
                  {ins.byAction.map((a) => (
                    <TableRow key={a.action}>
                      <TableCell className="font-medium">{actionLabel(a.action)}</TableCell>
                      <TableCell className="text-right tabular-nums text-muted-foreground">{a.count} anrop · {a.avgLatencyMs} ms i snitt</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        </div>
      )}
    </div>
  );
}

function Metric({ label, value, suffix, icon: Icon }: { label: string; value: number; suffix?: string; icon?: LucideIcon }) {
  return (
    <div className="flex items-start gap-3 p-5">
      {Icon && <Icon className="mt-1 size-5 text-muted-foreground/80" aria-hidden="true" />}
      <div>
        <div className="font-display text-3xl tabular-nums">
          <Counter value={value} />{suffix}
        </div>
        <div className="mt-1 text-[11px] font-medium uppercase tracking-[0.14em] text-muted-foreground">{label}</div>
      </div>
    </div>
  );
}
