'use client';

import { useState, type ReactNode } from 'react';
import {
  ShieldCheck,
  Activity,
  FileText,
  TrendingUp,
  Clock,
  AlertTriangle,
  ListChecks,
  ChevronRight,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { getStatusConfig, parseReportSummary, stripEmoji } from './utils';
import type { WorkerReport } from './utils';

/**
 * Polished, commercial-grade Slutrapport card. Renders the worker's quality
 * report as clean, scannable sections — status, verification, engine, fields,
 * CV, blockers, Q&A table, and timeline — with professional iconography and
 * no emojis.
 */
export function WorkerReportCard({ report }: { report: WorkerReport }) {
  const hasStructured = Boolean(report.statusLabel || report.verification || report.engines);
  const parsed = !hasStructured ? parseReportSummary(report.summary) : null;
  const statusLabel = report.statusLabel ?? parsed?.status ?? 'Slutrapport';
  const minutes = report.minutes != null ? `${report.minutes} min` : parsed?.minutes ?? null;
  const verification = report.verification;
  const engines = report.engines ?? [];
  const filledFields = report.filledFields ?? (parsed?.details ?? []);
  const cv = report.cv;
  const cvUploaded = report.cvUploaded;
  const blockers = report.blockers ?? [];
  const reason = report.reason ?? parsed?.reason ?? null;
  const nextStep = report.nextStep ?? parsed?.nextStep ?? null;
  const answers = report.answers;
  const steps = report.steps ?? [];
  const [showTimeline, setShowTimeline] = useState(false);
  const status = report.status;
  const cfg = getStatusConfig(status, statusLabel);

  const metaItems: { label: string; value: string; icon: ReactNode; success?: boolean }[] = [
    verification ? { label: 'Verifiering', value: verification, icon: <ShieldCheck className="size-4" /> } : null,
    engines.length ? { label: 'Motor', value: engines.join(' → '), icon: <Activity className="size-4" /> } : null,
    cv ? { label: 'CV', value: cv, icon: <FileText className="size-4" />, success: cvUploaded } : null,
    report.phase ? { label: 'Fas', value: report.phase.replaceAll('_', ' ').toLowerCase(), icon: <TrendingUp className="size-4" /> } : null,
    minutes ? { label: 'Tidsåtgång', value: minutes, icon: <Clock className="size-4" /> } : null,
  ].filter(Boolean) as { label: string; value: string; icon: ReactNode; success?: boolean }[];

  return (
    <section className="overflow-hidden rounded-2xl border border-border bg-card shadow-sm print:shadow-none">
      {/* Header */}
      <div className="flex items-center justify-between gap-3 border-b border-border bg-muted/30 px-5 py-3.5">
        <h3 className="flex items-center gap-2 text-xs font-semibold uppercase tracking-[0.14em] text-muted-foreground">
          <ShieldCheck className="size-4 text-brand" aria-hidden="true" /> Slutrapport
        </h3>
        <span className="text-xs font-medium text-muted-foreground">
          {new Date(report.at).toLocaleString('sv-SE', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
        </span>
      </div>

      <div className="space-y-5 p-5">
        {/* Status banner */}
        <div className={`flex items-center gap-3 rounded-xl border px-4 py-3 ${cfg.banner}`}>
          <span className="shrink-0 opacity-90">{cfg.icon}</span>
          <div className="min-w-0 flex-1">
            <p className="font-semibold leading-tight">{cfg.label}</p>
            {minutes && <p className="mt-0.5 text-xs opacity-80">{minutes}</p>}
          </div>
        </div>

        {/* Key facts grid */}
        {metaItems.length > 0 && (
          <div className="grid gap-3 sm:grid-cols-2">
            {metaItems.map((item) => (
              <div key={item.label} className="flex items-start gap-3 rounded-xl border border-border bg-muted/20 px-3.5 py-2.5">
                <span className={`mt-0.5 shrink-0 text-muted-foreground ${item.success ? 'text-emerald-600' : ''}`}>{item.icon}</span>
                <div className="min-w-0">
                  <p className="text-[11px] font-semibold uppercase tracking-[0.12em] text-muted-foreground">{item.label}</p>
                  <p className={`mt-0.5 text-sm font-medium leading-tight ${item.success ? 'text-emerald-700' : 'text-foreground'}`}>
                    {item.value}
                  </p>
                </div>
              </div>
            ))}
          </div>
        )}

        {/* Filled fields */}
        {filledFields.length > 0 && (
          <div>
            <p className="mb-2 text-[11px] font-semibold uppercase tracking-[0.12em] text-muted-foreground">
              Fält ifyllda i formuläret
            </p>
            <div className="flex flex-wrap gap-1.5">
              {filledFields.map((field, i) => (
                <Badge key={i} variant="secondary" className="rounded-md px-2.5 py-1 font-normal">{field}</Badge>
              ))}
            </div>
          </div>
        )}

        {/* Blockers */}
        {blockers.length > 0 && (
          <div className="rounded-xl border border-amber-200/70 bg-amber-50/70 px-4 py-3">
            <p className="mb-1.5 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.12em] text-amber-800">
              <AlertTriangle className="size-3.5" aria-hidden="true" /> Hinder
            </p>
            <ul className="space-y-1 text-sm text-amber-900">
              {blockers.map((b, i) => <li key={i} className="flex items-start gap-2"><span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-amber-500/60" />{b}</li>)}
            </ul>
          </div>
        )}

        {/* Reason + Next step */}
        {reason && (
          <div className="rounded-xl border border-amber-200/70 bg-amber-50/60 px-4 py-3.5">
            <p className="text-[11px] font-semibold uppercase tracking-[0.12em] text-amber-800">Varför det gick som det gick</p>
            <p className="mt-1.5 text-sm leading-relaxed text-amber-900">{reason}</p>
          </div>
        )}
        {nextStep && (
          <div className="rounded-xl border border-emerald-200/70 bg-emerald-50/60 px-4 py-3.5">
            <p className="text-[11px] font-semibold uppercase tracking-[0.12em] text-emerald-800">Nästa steg</p>
            <p className="mt-1.5 text-sm leading-relaxed text-emerald-900">{nextStep}</p>
          </div>
        )}

        {/* Q&A table */}
        {answers.length > 0 && (
          <div className="overflow-hidden rounded-2xl border border-border">
            <div className="flex items-center justify-between border-b border-border bg-muted/30 px-4 py-2.5">
              <p className="text-[11px] font-semibold uppercase tracking-[0.12em] text-muted-foreground">
                Fält som faktiskt var ifyllda vid submit
              </p>
              <Badge variant="outline" className="rounded-md text-[11px] font-semibold">{answers.length} {answers.length === 1 ? 'fält' : 'fält'}</Badge>
            </div>
            <div className="max-h-96 divide-y divide-border overflow-auto">
              {answers.map((answer, index) => (
                <div key={`${answer.q}-${index}`} className="grid gap-3 px-4 py-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)]">
                  <span className="min-w-0 break-words text-sm text-muted-foreground">{answer.q}</span>
                  <span className="min-w-0 break-words text-sm font-medium text-foreground">{answer.a}</span>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Timeline */}
        {steps.length > 0 && (
          <div className="rounded-2xl border border-border bg-muted/20 p-1">
            <button
              type="button"
              onClick={() => setShowTimeline(!showTimeline)}
              className="flex w-full items-center justify-between gap-3 rounded-xl px-4 py-3 text-left text-sm font-medium text-foreground hover:bg-muted/40 transition-colors"
            >
              <span className="flex items-center gap-2">
                <ListChecks className="size-4 text-muted-foreground" aria-hidden="true" />
                {showTimeline ? 'Dölj steglogg' : `Visa steglogg (${steps.length} steg)`}
              </span>
              <ChevronRight className={`size-4 shrink-0 text-muted-foreground transition-transform ${showTimeline ? 'rotate-90' : ''}`} aria-hidden="true" />
            </button>
            {showTimeline && (
              <ol className="mx-4 mb-4 space-y-2 border-l border-border pl-4">
                {steps.map((s, i) => (
                  <li key={i} className="relative">
                    <span className="absolute -left-[1.15rem] top-1.5 size-2 rounded-full bg-brand/60" />
                    <span className="text-[11px] font-medium text-muted-foreground">
                      {new Date(s.t).toLocaleTimeString('sv-SE', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}
                    </span>
                    <p className="text-sm text-foreground">{stripEmoji(s.step)}</p>
                    {s.detail && <p className="text-xs text-muted-foreground">{stripEmoji(s.detail)}</p>}
                  </li>
                ))}
              </ol>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
