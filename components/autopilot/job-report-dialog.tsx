'use client';

import { useQuery } from '@tanstack/react-query';
import {
  CheckCircle2,
  CircleAlert,
  Clock3,
  Cpu,
  ExternalLink,
  FileText,
  KeyRound,
  Loader2,
  ReceiptText,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';

export type Report = {
  job: { id: string; title: string; company: string; location: string | null; source: string | null; applyUrl: string; provider: string };
  outcome: string;
  verified: boolean;
  summary: string | null;
  timing: { startedAt: string; endedAt: string | null; durationMs: number | null };
  score: { total: number | null; assessment: unknown; strategy: unknown };
  application: { status: string; coverLetter: string; critique: unknown; createdAt: string } | null;
  downloads: { cv: string | null; coverLetter: string | null };
  questionsAndAnswers: Array<{ question: string; answer: string; source?: string; grounded?: boolean; sensitivity?: string; occurredAt?: string }>;
  files: Array<{ name: string; mime: string | null; kind: string; source: string; contentHash?: string; claimToFact?: unknown }>;
  portalAccount: { account_email: string; status: string; last_verified_at: string | null } | null;
  consents: Array<{ kind: string; version: string; target: string | null; status: string; origin: string; at: string; consumedAt: string | null; completedAt: string | null }>;
  accountEvents: Array<{ at: string; code: string | null; step: string; detail: string | null; engine: string | null; source: string | null }>;
  engineSteps: Array<{ at: string; code: string | null; step: string; detail: string | null; engine: string | null; source: string | null }>;
  submissionEvidence: Array<{ type: string; reference: string | null; confidence: number; collectedAt: string }>;
  costs: { usd: number; calls: Array<{ node: string; model: string; usd: number }> };
  blockers: Array<{ id: string; kind: string; prompt: unknown; created_at: string }>;
  diagnostics: Array<{ at: string; code: string; message: string | null; diagnostics: unknown }>;
  audit?: { fieldCount: number; artifactCount: number; reportCount: number; latestReportHash: string | null };
};

export async function loadReport(jobId: string): Promise<Report> {
  const response = await fetch(`/api/v1/jobs/${encodeURIComponent(jobId)}/report`, { cache: 'no-store' });
  const data = await response.json().catch(() => null) as { success?: boolean; report?: Report; error?: string } | null;
  if (!response.ok || !data?.success || !data.report) throw new Error(data?.error ?? 'Rapporten kunde inte läsas');
  return data.report;
}

function formatDuration(value: number | null): string {
  if (value == null) return 'Pågår';
  const minutes = Math.max(1, Math.round(value / 60_000));
  return `${minutes} min`;
}

function formatTimestamp(value: string): string {
  return new Intl.DateTimeFormat('sv-SE', { dateStyle: 'short', timeStyle: 'short' }).format(new Date(value));
}

function SectionTitle({ icon: Icon, children }: { icon: typeof ReceiptText; children: React.ReactNode }) {
  return (
    <h3 className="flex items-center gap-2 text-sm font-semibold">
      <Icon className="size-4 text-muted-foreground" aria-hidden="true" />
      {children}
    </h3>
  );
}

export function JobReportDialog({ jobId, open, onOpenChange }: { jobId: string | null; open: boolean; onOpenChange: (open: boolean) => void }) {
  const query = useQuery({
    queryKey: ['job-report', jobId],
    queryFn: () => loadReport(jobId!),
    enabled: open && Boolean(jobId),
  });
  const report = query.data;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[88vh] overflow-hidden p-0 sm:max-w-4xl">
        <DialogHeader className="border-b border-border px-5 py-4 pr-12">
          <div className="flex flex-wrap items-center gap-2">
            <DialogTitle>{report?.job.title ?? 'Ansökningsrapport'}</DialogTitle>
            {report && (
              <Badge variant={report.verified ? 'secondary' : report.outcome === 'SUBMIT_UNVERIFIED' ? 'outline' : 'destructive'}>
                {report.verified ? 'Verifierat skickad' : report.outcome === 'SUBMIT_UNVERIFIED' ? 'Inväntar kvitto' : report.outcome}
              </Badge>
            )}
          </div>
          <DialogDescription>
            {report ? `${report.job.company} · ${report.job.provider}` : 'Läser den auditerbara rapporten…'}
          </DialogDescription>
        </DialogHeader>

        <div className="max-h-[calc(88vh-92px)] overflow-y-auto px-5 py-5">
          {query.isLoading ? (
            <div className="grid min-h-60 place-items-center text-sm text-muted-foreground">
              <span className="inline-flex items-center gap-2"><Loader2 className="size-4 animate-spin" /> Läser rapport</span>
            </div>
          ) : query.isError ? (
            <div className="flex min-h-60 flex-col items-center justify-center gap-3 text-center">
              <CircleAlert className="size-6 text-destructive" />
              <p className="text-sm font-medium">Rapporten kunde inte öppnas</p>
              <p className="text-sm text-muted-foreground">{query.error.message}</p>
              <Button variant="outline" onClick={() => query.refetch()}>Försök igen</Button>
            </div>
          ) : report ? (
            <div className="space-y-7">
              <div className="grid gap-px overflow-hidden rounded-lg border border-border bg-border sm:grid-cols-4">
                <div className="bg-background p-3">
                  <p className="text-xs text-muted-foreground">Utfall</p>
                  <p className="mt-1 flex items-center gap-1.5 text-sm font-medium">
                    {report.verified ? <CheckCircle2 className="size-4 text-emerald-600" /> : <CircleAlert className="size-4 text-amber-600" />}
                    {report.verified ? 'Verifierad' : 'Inte verifierad'}
                  </p>
                </div>
                <div className="bg-background p-3">
                  <p className="text-xs text-muted-foreground">Matchning</p>
                  <p className="mt-1 text-sm font-medium">{report.score.total == null ? 'Ej bedömd' : `${Math.round(report.score.total * 100)} / 100`}</p>
                </div>
                <div className="bg-background p-3">
                  <p className="text-xs text-muted-foreground">Tid</p>
                  <p className="mt-1 text-sm font-medium">{formatDuration(report.timing.durationMs)}</p>
                </div>
                <div className="bg-background p-3">
                  <p className="text-xs text-muted-foreground">AI-kostnad</p>
                  <p className="mt-1 font-mono text-sm font-medium">${report.costs.usd.toFixed(4)}</p>
                </div>
              </div>

              {report.summary && (
                <section className="space-y-2">
                  <SectionTitle icon={ReceiptText}>Sammanfattning</SectionTitle>
                  <p className="whitespace-pre-wrap text-sm leading-6 text-muted-foreground">{report.summary}</p>
                </section>
              )}

              <section className="space-y-3">
                <SectionTitle icon={CheckCircle2}>Frågor och svar</SectionTitle>
                {report.questionsAndAnswers.length ? (
                  <dl className="divide-y divide-border border-y border-border">
                    {report.questionsAndAnswers.map((row) => (
                      <div key={`${row.question}:${row.answer}`} className="grid gap-1 py-3 sm:grid-cols-[minmax(12rem,0.8fr)_1.2fr] sm:gap-5">
                        <dt className="text-sm font-medium">{row.question}</dt>
                        <dd className="text-sm text-muted-foreground">
                          <span>{row.answer}</span>
                          {row.source && <span className="mt-1 block text-xs">{row.source}{row.grounded ? ' · verifierat underlag' : ''}</span>}
                        </dd>
                      </div>
                    ))}
                  </dl>
                ) : <p className="text-sm text-muted-foreground">Inga formulärsvar sparades för den här körningen.</p>}
              </section>

              <div className="grid gap-7 lg:grid-cols-2">
                <section className="space-y-3">
                  <SectionTitle icon={FileText}>Filer och brev</SectionTitle>
                  <ul className="divide-y divide-border border-y border-border">
                    {report.files.map((file) => (
                      <li key={`${file.name}:${file.source}`} className="flex items-center justify-between gap-3 py-3 text-sm">
                        <span className="truncate font-medium">{file.name}</span>
                        <span className="text-xs text-muted-foreground">{file.kind} · {file.source}</span>
                      </li>
                    ))}
                    {!report.files.length && <li className="py-3 text-sm text-muted-foreground">Ingen fil registrerad.</li>}
                  </ul>
                  <div className="flex flex-wrap gap-2">
                    {report.downloads.cv && <Button size="sm" variant="outline" render={<a href={report.downloads.cv} />}>Hämta exakt CV</Button>}
                    {report.downloads.coverLetter && <Button size="sm" variant="outline" render={<a href={report.downloads.coverLetter} />}>Hämta brev som PDF</Button>}
                  </div>
                  {report.application?.coverLetter && (
                    <details className="border-b border-border pb-3 text-sm">
                      <summary className="cursor-pointer font-medium">Visa personligt brev</summary>
                      <p className="mt-3 whitespace-pre-wrap leading-6 text-muted-foreground">{report.application.coverLetter}</p>
                    </details>
                  )}
                </section>

                <section className="space-y-3">
                  <SectionTitle icon={KeyRound}>Portal och konto</SectionTitle>
                  <dl className="divide-y divide-border border-y border-border text-sm">
                    <div className="flex justify-between gap-4 py-3"><dt className="text-muted-foreground">Portal</dt><dd className="font-medium">{report.job.provider}</dd></div>
                    <div className="flex justify-between gap-4 py-3"><dt className="text-muted-foreground">Konto</dt><dd className="truncate font-medium">{report.portalAccount?.account_email ?? 'Inget konto registrerat'}</dd></div>
                    <div className="flex justify-between gap-4 py-3"><dt className="text-muted-foreground">Kontostatus</dt><dd className="font-medium">{report.portalAccount?.status ?? 'Okänd'}</dd></div>
                  </dl>
                  <a href={report.job.applyUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 text-sm font-medium text-primary hover:underline">
                    Öppna ansökningssidan <ExternalLink className="size-3.5" />
                  </a>
                </section>
              </div>

              <section className="space-y-3">
                <SectionTitle icon={ReceiptText}>Submitbevis</SectionTitle>
                {report.submissionEvidence.length ? (
                  <div className="overflow-hidden rounded-lg border border-border">
                    <table className="w-full text-left text-sm">
                      <thead className="bg-muted/60 text-xs text-muted-foreground"><tr><th className="px-3 py-2 font-medium">Typ</th><th className="px-3 py-2 font-medium">Referens</th><th className="px-3 py-2 font-medium">Säkerhet</th><th className="px-3 py-2 font-medium">Tid</th></tr></thead>
                      <tbody className="divide-y divide-border">
                        {report.submissionEvidence.map((item, index) => (
                          <tr key={`${item.type}:${item.reference}:${index}`}><td className="px-3 py-2 font-medium">{item.type}</td><td className="max-w-72 truncate px-3 py-2 text-muted-foreground">{item.reference ?? '—'}</td><td className="px-3 py-2">{Math.round(item.confidence * 100)}%</td><td className="px-3 py-2 text-muted-foreground">{formatTimestamp(item.collectedAt)}</td></tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : <p className="text-sm text-muted-foreground">Inget verifierande portal- eller arbetsgivarbevis har hittats ännu.</p>}
              </section>

              <section className="space-y-3">
                <SectionTitle icon={Cpu}>Motorlogg</SectionTitle>
                <ol className="border-l border-border pl-4">
                  {report.engineSteps.slice(-40).map((step, index) => (
                    <li key={`${step.at}:${step.step}:${index}`} className="relative pb-4 text-sm last:pb-0">
                      <span className="absolute -left-[1.2rem] top-1.5 size-2 rounded-full bg-muted-foreground" />
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium">{step.step}</span>
                        {step.engine && <Badge variant="outline">{step.engine}</Badge>}
                        <time className="ml-auto text-xs text-muted-foreground">{formatTimestamp(step.at)}</time>
                      </div>
                      {step.detail && <p className="mt-1 text-muted-foreground">{step.detail}</p>}
                    </li>
                  ))}
                </ol>
              </section>

              {(report.diagnostics.length > 0 || report.blockers.length > 0) && (
                <details className="border-t border-border pt-4">
                  <summary className="flex cursor-pointer items-center gap-2 text-sm font-medium"><Clock3 className="size-4 text-muted-foreground" /> Diagnostik och hinder</summary>
                  <div className="mt-3 space-y-2 font-mono text-xs text-muted-foreground">
                    {report.diagnostics.map((item, index) => <p key={`${item.code}:${index}`}><span className="text-foreground">{item.code}</span> · {item.message ?? 'Ingen detalj'}</p>)}
                    {report.blockers.map((item) => <p key={item.id}><span className="text-foreground">{item.kind}</span> · väntar sedan {formatTimestamp(item.created_at)}</p>)}
                  </div>
                </details>
              )}
            </div>
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}
