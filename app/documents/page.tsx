'use client';

import { useMemo, useState, type ReactNode } from 'react';
import { toast } from 'sonner';
import { FileText, Loader2, Copy, Printer, AlertTriangle, Sparkles, Search } from 'lucide-react';
import { useJobs, type Job } from '@/lib/api';
import { PageHeader } from '@/components/ui/page-header';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { Alert, AlertTitle, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { EmptyState } from '@/components/ui/empty-state';
import { Skeleton } from '@/components/ui/skeleton';

type ResumeDoc = {
  name: string;
  headline: string;
  location: string | null;
  email: string | null;
  phone: string | null;
  links: string[];
  summary: string;
  experience: { role: string; company: string; period: string; bullets: string[] }[];
  skills: string[];
  education: { school: string; detail: string; period: string }[];
  provenance: {
    version: string;
    documentHash: string;
    factSnapshotHash: string;
    claimToFact: { path: string; factIds: string[] }[];
  };
};

type Scan = { ats_score: number; present_keywords: string[]; missing_keywords: string[]; suggestions: string[] };

function resumeToText(r: ResumeDoc): string {
  const exp = r.experience
    .map((e) => `${e.role} — ${e.company} (${e.period})\n${e.bullets.map((b) => `• ${b}`).join('\n')}`)
    .join('\n\n');
  const edu = r.education.map((e) => `${e.school} — ${e.detail} (${e.period})`).join('\n');
  return [
    r.name,
    r.headline,
    [r.location, r.email, r.phone, ...r.links].filter(Boolean).join(' · '),
    '',
    r.summary,
    '',
    'EXPERIENCE',
    exp,
    '',
    'SKILLS',
    r.skills.join(', '),
    '',
    'EDUCATION',
    edu,
  ].join('\n');
}

function jobLabel(j: Job) {
  return `${j.title} — ${j.company}`;
}

function ActionButton({ busy, loading, onClick, disabled, icon, children }: { busy?: boolean; loading?: boolean; onClick?: () => void; disabled?: boolean; icon?: ReactNode; children: ReactNode }) {
  return (
    <Button disabled={disabled || busy || loading} onClick={onClick}>
      {busy || loading ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : icon}
      {children}
    </Button>
  );
}

export default function DocumentsPage() {
  const { data, isLoading, isError } = useJobs();

  const [buildJob, setBuildJob] = useState('');
  const [resume, setResume] = useState<ResumeDoc | null>(null);
  const [scanJob, setScanJob] = useState('');
  const [scan, setScan] = useState<Scan | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const jobOptions = useMemo(
    () => [
      { value: '', label: 'Inget specifikt jobb (generellt CV)' },
      ...(data?.jobs ?? []).map((j) => ({ value: j.id, label: jobLabel(j) })),
    ],
    [data?.jobs],
  );
  const jobs = data?.jobs ?? [];

  async function run<T>(key: string, url: string, body: unknown, onOk: (json: T) => void) {
    if (busy) return;
    setBusy(key);
    const id = toast.loading('Bearbetar…');
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const json = await res.json().catch(() => ({ success: false }));
      if (!json.success) throw new Error(json.error ?? 'Begäran misslyckades');
      onOk(json);
      toast.success('Klart.', { id });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Något gick fel.', { id });
    } finally {
      setBusy(null);
    }
  }

  function copyResume() {
    if (!resume) return;
    navigator.clipboard.writeText(resumeToText(resume));
    toast.success('CV-text kopierad till urklipp.');
  }

  if (isError) {
    return (
      <div className="mx-auto max-w-3xl px-5 py-10 sm:px-8">
        <PageHeader eyebrow="Dokument" title="CV-verktyg" description="Bygg och förbättra dina ansökningsdokument baserat på din profil." />
        <EmptyState icon={FileText} title="Kunde inte läsa jobblistan" description="Kontrollera anslutningen och försök igen." />
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-3xl px-5 py-10 sm:px-8">
      <PageHeader
        eyebrow="Dokument"
        title="CV-verktyg"
        description="Bygg ett skräddarsytt, ATS-vänligt CV utifrån din profil, testa det mot ett jobb och se vilka nyckelord som saknas."
      />

      {/* Build */}
      <Card className="mb-6">
        <CardHeader>
          <CardTitle className="flex items-center gap-2"><Sparkles className="size-4 text-brand" aria-hidden="true" /> Bygg ett CV</CardTitle>
          <CardDescription>Generera ett CV som är anpassat efter jobbet eller din generella profil.</CardDescription>
        </CardHeader>
        <CardContent>
          {isLoading ? (
            <Skeleton className="h-10 w-full" />
          ) : jobs.length === 0 ? (
            <p className="text-sm text-muted-foreground">Inga jobb än. Hitta jobb i Autopilot först för att skräddarsy ett CV.</p>
          ) : (
            <div className="flex flex-col gap-3 sm:flex-row">
              <label htmlFor="buildJob" className="sr-only">Anpassa efter jobb</label>
              <Select value={buildJob} onValueChange={(value) => setBuildJob(value ?? '')}>
                <SelectTrigger id="buildJob" className="flex-1">
                  <SelectValue>{(value) => jobOptions.find((j) => j.value === value)?.label ?? value}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {jobOptions.map((j) => (
                    <SelectItem key={j.value} value={j.value}>{j.label}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <ActionButton
                busy={busy === 'build'}
                icon={<Sparkles className="size-4" aria-hidden="true" />}
                onClick={() => run<{ resume: ResumeDoc }>('build', '/api/resume/build', { jobId: buildJob || undefined }, (json) => setResume(json.resume))}
              >
                Bygg CV
              </ActionButton>
            </div>
          )}

          {resume && (
            <Card className="mt-5">
              <CardHeader>
                <CardTitle className="flex items-center gap-2"><FileText className="size-4 text-brand" aria-hidden="true" /> Byggt CV</CardTitle>
                <CardDescription>{resume.name} · {resume.headline}</CardDescription>
              </CardHeader>
              <CardContent>
                <div className="flex flex-wrap gap-2">
                  <Button size="sm" variant="outline" onClick={copyResume}><Copy className="size-4" aria-hidden="true" /> Kopiera</Button>
                  <Button size="sm" variant="outline" onClick={() => window.print()}><Printer className="size-4" aria-hidden="true" /> Skriv ut / PDF</Button>
                </div>
                <p className="mt-4 text-sm">{resume.summary}</p>
                <div className="mt-4 space-y-3">
                  {resume.experience.map((e, i) => (
                    <div key={i}>
                      <p className="text-sm font-medium">
                        {e.role} — {e.company} <span className="text-muted-foreground">({e.period})</span>
                      </p>
                      <ul className="mt-1 list-disc pl-5 text-sm text-foreground/90">{e.bullets.map((b, k) => <li key={k}>{b}</li>)}</ul>
                    </div>
                  ))}
                </div>
                {resume.skills.length > 0 && (
                  <p className="mt-4 text-sm"><span className="font-medium">Kompetenser:</span> {resume.skills.join(', ')}</p>
                )}
                <p className="mt-4 text-xs text-muted-foreground">
                  Verifierad faktagrund · {resume.provenance.claimToFact.length} påståenden spårade · dokument {resume.provenance.documentHash.slice(0, 12)}
                </p>
              </CardContent>
            </Card>
          )}
        </CardContent>
      </Card>

      {/* Scan */}
      <Card className="mb-6">
        <CardHeader>
          <CardTitle className="flex items-center gap-2"><AlertTriangle className="size-4 text-amber-500" aria-hidden="true" /> ATS-granskning</CardTitle>
          <CardDescription>Jämför ditt profil-CV mot ett jobb och se matchningsgrad samt saknade nyckelord.</CardDescription>
        </CardHeader>
        <CardContent>
          {isLoading ? (
            <Skeleton className="h-10 w-full" />
          ) : jobs.length === 0 ? (
            <p className="text-sm text-muted-foreground">Inga jobb att granska än.</p>
          ) : (
            <div className="flex flex-col gap-3 sm:flex-row">
              <label htmlFor="scanJob" className="sr-only">Granska mot jobb</label>
              <Select value={scanJob} onValueChange={(value) => setScanJob(value ?? '')}>
                <SelectTrigger id="scanJob" className="flex-1">
                  <SelectValue>{(value) => (value ? jobOptions.find((j) => j.value === value)?.label : 'Välj ett jobb…')}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {jobOptions
                    .filter((j) => j.value !== '')
                    .map((j) => (
                      <SelectItem key={j.value} value={j.value}>{j.label}</SelectItem>
                    ))}
                </SelectContent>
              </Select>
              <ActionButton
                busy={busy === 'scan'}
                disabled={!scanJob}
                icon={<Search className="size-4" aria-hidden="true" />}
                onClick={() => run<{ scan: Scan }>('scan', '/api/resume/scan', { jobId: scanJob }, (json) => setScan(json.scan))}
              >
                Granska
              </ActionButton>
            </div>
          )}

          {scan && (
            <Card className="mt-5">
              <CardHeader>
                <CardTitle className="flex items-center gap-2"><AlertTriangle className="size-4 text-amber-500" aria-hidden="true" /> ATS-granskning resultat</CardTitle>
                <CardDescription>
                  Matchningsgrad: <span className="font-display text-2xl">{scan.ats_score}</span>/100
                </CardDescription>
              </CardHeader>
              <CardContent>
                {scan.present_keywords.length > 0 && (
                  <p className="text-sm"><span className="font-medium">Hittade nyckelord:</span> {scan.present_keywords.join(', ')}</p>
                )}
                {scan.missing_keywords.length > 0 && (
                  <p className="mt-2 text-sm"><span className="font-medium">Saknade nyckelord:</span> {scan.missing_keywords.join(', ')}</p>
                )}
                {scan.suggestions.length > 0 && (
                  <ul className="mt-2 list-disc pl-5 text-sm text-foreground/90">{scan.suggestions.map((s, i) => <li key={i}>{s}</li>)}</ul>
                )}
              </CardContent>
            </Card>
          )}
        </CardContent>
      </Card>

      {/* Translation remains disabled until translated claims can retain the
          same fact-level provenance as the source artifact. */}
      <Card>
        <CardHeader>
          <CardTitle>Översättning</CardTitle>
          <CardDescription>Fri översättning är för närvarande avstängd i den säkra v1-profilen.</CardDescription>
        </CardHeader>
        <CardContent>
          <Alert variant="info">
            <AlertTitle>Översättning är inaktiverad</AlertTitle>
            <AlertDescription>
              Rå CV- eller brevtext skickas aldrig till en extern modell; översättning aktiveras först när claim-to-fact-spårningen kan bevaras genom hela översättningen.
            </AlertDescription>
          </Alert>
        </CardContent>
      </Card>
    </div>
  );
}
