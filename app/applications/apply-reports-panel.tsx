'use client';

import { FileText, ShieldCheck } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { StatusPill } from './status-pill';
import { parseReportSummary, stripEmoji, taskStatusLabel } from './utils';
import type { WorkItem } from '@/lib/api';

export function ApplyReportsPanel({ finished, onOpen }: { finished: WorkItem[]; onOpen: (jobId: string) => void }) {
  const reports = finished.filter((item) => item.report || item.answers.length > 0).slice(0, 8);
  if (reports.length === 0) return null;
  return (
    <section className="mb-6 rounded-xl border border-border bg-card p-4">
      <div className="mb-3 flex items-center justify-between gap-3">
        <div>
          <p className="flex items-center gap-2 text-sm font-medium">
            <ShieldCheck className="size-4 text-emerald-600" aria-hidden="true" />
            Slutrapporter
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            Läs exakt vad workern gjorde och vilka fråga-svar som fanns i formuläret vid slutet.
          </p>
        </div>
        <Badge variant="outline">{reports.length} rapporter</Badge>
      </div>
      <ul className="space-y-2">
        {reports.map((item) => (
          <li key={item.taskId} className="rounded-lg border border-border bg-muted/20 p-3">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="min-w-0">
                <p className="truncate text-sm font-medium">{stripEmoji(item.title ?? item.jobKey)}</p>
                <p className="truncate text-xs text-muted-foreground">{stripEmoji(item.company ?? 'Okänt företag')} · {taskStatusLabel(item.status, item.phase)}</p>
              </div>
              <StatusPill status={item.status} />
            </div>
            {item.report && (() => {
              const parsed = parseReportSummary(item.report);
              if (item.status === 'SUBMITTED_VERIFIED') {
                return <p className="mt-2 text-sm text-emerald-700">Skickad och verifierad av portal eller arbetsgivarmejl.</p>;
              }
              return (
                <p className="mt-2 truncate text-sm text-muted-foreground" title={stripEmoji(item.report)}>
                  {parsed.status}{parsed.reason ? ` — ${parsed.reason}` : ''}
                </p>
              );
            })()}
            <div className="mt-2 flex justify-end">
              <Button size="sm" variant="outline" onClick={() => onOpen(item.jobId)}>
                <FileText className="size-4" aria-hidden="true" />
                Öppna full rapport
              </Button>
            </div>
            {item.answers.length > 0 && (
              <details className="mt-2 text-sm">
                <summary className="cursor-pointer font-medium text-brand">Visa vad som fylldes i ({item.answers.length})</summary>
                <dl className="mt-2 max-h-96 divide-y divide-border overflow-auto rounded-lg border border-border bg-card">
                  {item.answers.map((answer, index) => (
                    <div key={`${answer.q}-${index}`} className="grid gap-1 px-3 py-2.5 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)]">
                      <dt className="min-w-0 break-words text-muted-foreground">{answer.q}</dt>
                      <dd className="min-w-0 break-words font-medium">{answer.a}</dd>
                    </div>
                  ))}
                </dl>
              </details>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
