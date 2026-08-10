'use client';

import Link from 'next/link';
import { useQuery } from '@tanstack/react-query';
import { ArrowLeft, CheckCircle2, CircleAlert, Cpu, ExternalLink, FileText, Handshake, Loader2, ReceiptText, ShieldCheck } from 'lucide-react';
import { loadReport } from '@/components/autopilot/job-report-dialog';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { EmptyState } from '@/components/ui/empty-state';
import { PageHeader } from '@/components/ui/page-header';

function stamp(value: string) {
  return new Intl.DateTimeFormat('sv-SE', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value));
}

export function ApplicationReportPage({ jobId }: { jobId: string }) {
  const query = useQuery({ queryKey: ['job-report', jobId], queryFn: () => loadReport(jobId) });
  if (query.isLoading) return <div className="grid min-h-[60vh] place-items-center text-sm text-muted-foreground"><span className="inline-flex items-center gap-2"><Loader2 className="size-4 animate-spin" /> Läser revisionsrapport</span></div>;
  if (query.isError || !query.data) return <div className="mx-auto max-w-5xl px-5 py-8"><EmptyState icon={CircleAlert} title="Rapporten kunde inte läsas" description={query.error?.message ?? 'Jobbet eller rapportunderlaget saknas.'} action={<Button variant="outline" render={<Link href="/applications" />}>Till resultat</Button>} /></div>;
  const report = query.data;

  return (
    <div className="mx-auto max-w-6xl px-5 py-7 sm:px-7">
      <PageHeader
        eyebrow="Permanent ansökningsrapport"
        title={report.job.title}
        description={`${report.job.company}${report.job.location ? ` · ${report.job.location}` : ''}`}
        actions={<div className="flex gap-2"><Button variant="outline" render={<Link href="/applications" />}><ArrowLeft /> Resultat</Button><Button variant="outline" render={<a href={report.job.applyUrl} target="_blank" rel="noreferrer" />}>Annons <ExternalLink /></Button></div>}
      />

      {!report.verified && (
        <Alert variant="warning" className="mb-5">
          <AlertTitle>{report.outcome === 'SUBMIT_UNVERIFIED' ? 'Submit kan ha skett men är inte verifierad' : 'Ingen verifierad submission'}</AlertTitle>
          <AlertDescription>Nexus gör aldrig ett nytt slutklick automatiskt i ett osäkert läge. Rapporten visar endast hostobserverat underlag.</AlertDescription>
        </Alert>
      )}

      <div className="mb-5 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Card><CardContent className="p-4"><p className="text-xs text-muted-foreground">Utfall</p><p className="mt-1 flex items-center gap-2 font-medium">{report.verified ? <CheckCircle2 className="size-4 text-emerald-600" /> : <CircleAlert className="size-4 text-amber-600" />}{report.verified ? 'Verifierat skickad' : report.outcome}</p></CardContent></Card>
        <Card><CardContent className="p-4"><p className="text-xs text-muted-foreground">Matchning</p><p className="mt-1 font-mono font-medium">{report.score.total == null ? 'Ej bedömd' : `${Math.round(report.score.total * 100)} / 100`}</p></CardContent></Card>
        <Card><CardContent className="p-4"><p className="text-xs text-muted-foreground">Ifyllda fält</p><p className="mt-1 font-mono font-medium">{report.audit?.fieldCount ?? report.questionsAndAnswers.length}</p></CardContent></Card>
        <Card><CardContent className="p-4"><p className="text-xs text-muted-foreground">AI-kostnad</p><p className="mt-1 font-mono font-medium">${report.costs.usd.toFixed(4)}</p></CardContent></Card>
      </div>

      <div className="grid gap-5 lg:grid-cols-[minmax(0,1.35fr)_minmax(18rem,0.65fr)]">
        <div className="space-y-5">
          <Card>
            <CardHeader><CardTitle className="flex items-center gap-2"><ReceiptText className="size-4" /> Exakt ifyllda svar</CardTitle><CardDescription>Värden kommer från hostens auditlogg. Skyddade fält visas inte i klartext.</CardDescription></CardHeader>
            <CardContent>
              {report.questionsAndAnswers.length ? <dl className="divide-y divide-border border-y border-border">{report.questionsAndAnswers.map((row, index) => <div key={`${row.question}:${index}`} className="grid gap-1 py-3 sm:grid-cols-[minmax(12rem,.8fr)_1.2fr] sm:gap-5"><dt className="text-sm font-medium">{row.question}</dt><dd className="text-sm text-muted-foreground"><p className="whitespace-pre-wrap text-foreground">{row.answer}</p><p className="mt-1 text-xs">{row.source ?? 'Historiskt workerunderlag'}{row.grounded ? ' · verifierat' : ''}</p></dd></div>)}</dl> : <p className="text-sm text-muted-foreground">Inga hostauditerade formulärsvar finns för körningen.</p>}
            </CardContent>
          </Card>

          <Card>
            <CardHeader><CardTitle className="flex items-center gap-2"><FileText className="size-4" /> Dokument och påståenden</CardTitle><CardDescription>Artefakter är hashbundna till jobb- och profilsnapshot när nytt auditunderlag finns.</CardDescription></CardHeader>
            <CardContent className="space-y-4">
              <ul className="divide-y divide-border border-y border-border">{report.files.map((file, index) => <li key={`${file.kind}:${index}`} className="flex items-start justify-between gap-4 py-3"><div><p className="text-sm font-medium">{file.name}</p><p className="text-xs text-muted-foreground">{file.kind} · {file.source}</p></div>{file.contentHash && <code className="max-w-44 truncate text-xs text-muted-foreground" title={file.contentHash}>{file.contentHash}</code>}</li>)}{!report.files.length && <li className="py-3 text-sm text-muted-foreground">Ingen artefakt registrerad.</li>}</ul>
              <div className="flex flex-wrap gap-2">{report.downloads.cv && <Button size="sm" variant="outline" render={<a href={report.downloads.cv} />}>Hämta exakt CV</Button>}{report.downloads.coverLetter && <Button size="sm" variant="outline" render={<a href={report.downloads.coverLetter} />}>Hämta brev som PDF</Button>}</div>
              {report.application?.coverLetter && <details className="rounded-md border p-3"><summary className="cursor-pointer text-sm font-medium">Visa exakt personligt brev</summary><p className="mt-3 whitespace-pre-wrap text-sm leading-6 text-muted-foreground">{report.application.coverLetter}</p></details>}
            </CardContent>
          </Card>

          <Card>
            <CardHeader><CardTitle className="flex items-center gap-2"><Cpu className="size-4" /> Motor- och händelselogg</CardTitle><CardDescription>Playwright → Stagehand prepare → lokal Skyvern, med hosten som ensam submit-executor.</CardDescription></CardHeader>
            <CardContent><ol className="border-l border-border pl-4">{report.engineSteps.slice(-60).map((step, index) => <li key={`${step.at}:${index}`} className="relative pb-4 text-sm last:pb-0"><span className="absolute -left-[1.2rem] top-1.5 size-2 rounded-full bg-muted-foreground" /><div className="flex flex-wrap gap-2"><span className="font-medium">{step.step}</span>{step.engine && <Badge variant="outline">{step.engine}</Badge>}<time className="ml-auto text-xs text-muted-foreground">{stamp(step.at)}</time></div>{step.detail && <p className="mt-1 text-muted-foreground">{step.detail}</p>}</li>)}</ol></CardContent>
          </Card>
        </div>

        <div className="space-y-5">
          <Card><CardHeader><CardTitle className="flex items-center gap-2"><Handshake className="size-4" /> Samtycken</CardTitle></CardHeader><CardContent className="space-y-3">{report.consents?.map((consent, index) => <div key={`${consent.kind}:${index}`} className="rounded-md border p-3 text-sm"><div className="flex justify-between gap-3"><span className="font-medium">{consent.kind}</span><Badge variant="outline">{consent.status}</Badge></div><p className="mt-1 text-xs text-muted-foreground">{consent.target ?? 'Inget mål'} · {consent.version}</p></div>)}{!report.consents?.length && <p className="text-sm text-muted-foreground">Inga samtyckeshändelser registrerade.</p>}</CardContent></Card>
          <Card><CardHeader><CardTitle className="flex items-center gap-2"><ShieldCheck className="size-4" /> Verifiering</CardTitle></CardHeader><CardContent className="space-y-3">{report.submissionEvidence.map((item, index) => <div key={`${item.type}:${index}`} className="rounded-md border p-3"><div className="flex justify-between gap-3"><span className="text-sm font-medium">{item.type}</span><Badge variant="outline">{Math.round(item.confidence * 100)}%</Badge></div><p className="mt-1 break-all text-xs text-muted-foreground">{item.reference ?? 'Ingen extern referens'}</p></div>)}{!report.submissionEvidence.length && <p className="text-sm text-muted-foreground">Inget kvalificerat submitbevis finns.</p>}</CardContent></Card>
          <Card><CardHeader><CardTitle>Osäkerhet och hinder</CardTitle></CardHeader><CardContent className="space-y-3">{report.blockers.map((item) => <div key={item.id} className="rounded-md border border-amber-200 bg-amber-50 p-3 text-sm"><p className="font-medium">{item.kind}</p><p className="mt-1 text-xs text-muted-foreground">Öppen sedan {stamp(item.created_at)}</p></div>)}{report.diagnostics.map((item, index) => <div key={`${item.code}:${index}`} className="rounded-md border p-3 text-sm"><p className="font-mono text-xs font-medium">{item.code}</p><p className="mt-1 text-muted-foreground">{item.message ?? 'Ingen detalj'}</p></div>)}{!report.blockers.length && !report.diagnostics.length && <p className="text-sm text-muted-foreground">Inga registrerade hinder.</p>}</CardContent></Card>
          <Card><CardHeader><CardTitle>Rapportintegritet</CardTitle></CardHeader><CardContent className="space-y-2 text-sm"><div className="flex justify-between"><span className="text-muted-foreground">Beständiga rapporter</span><strong>{report.audit?.reportCount ?? 0}</strong></div><div className="flex justify-between"><span className="text-muted-foreground">Dokumentartefakter</span><strong>{report.audit?.artifactCount ?? 0}</strong></div>{report.audit?.latestReportHash && <code className="block truncate rounded bg-muted p-2 text-xs" title={report.audit.latestReportHash}>{report.audit.latestReportHash}</code>}</CardContent></Card>
        </div>
      </div>
    </div>
  );
}
