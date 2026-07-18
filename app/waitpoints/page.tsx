'use client';

import { useMemo, useState } from 'react';
import { BellRing, Briefcase, MapPin, FileText, ExternalLink, ChevronDown, Check, PenLine, Loader2, AlertTriangle, Globe } from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { useWaitpoints, useJobs, type Waitpoint, type Job } from '@/lib/api';
import { PageHeader } from '@/components/ui/page-header';
import { EmptyState } from '@/components/ui/empty-state';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { Separator } from '@/components/ui/separator';
import { Alert, AlertTitle, AlertDescription } from '@/components/ui/alert';
import { cn } from '@/lib/utils';

const KIND_LABEL: Record<string, string> = {
  APPROVE_DRAFT: 'Granska utkast',
  ANSWER_QUESTION: 'Sann info/verifiering',
  SOLVE_CAPTCHA: 'Lös CAPTCHA',
  CONFIRM_SUBMIT: 'Autopilot-submit',
};

const ACTION_LABEL: Record<string, string> = {
  APPROVE_DRAFT: 'Godkänn',
  ANSWER_QUESTION: 'Klart, fortsätt',
  SOLVE_CAPTCHA: 'Klar, fortsätt',
  CONFIRM_SUBMIT: 'Fortsätt',
};

interface WpPrompt {
  summary?: string;
  applyUrl?: string | null;
  filled?: { label: string; value: string }[];
  missing?: { label: string; name?: string; reason: string; required?: boolean }[];
  provider?: string | null;
  liveViewUrl?: string | null;
  browserSessionId?: string | null;
  stageReport?: {
    step: number;
    url: string;
    provider: string;
    pageKind: string;
    fields: number;
    uploads: number;
    missing: number;
  }[];
}
function parsePrompt(prompt: unknown): WpPrompt {
  return prompt && typeof prompt === 'object' ? (prompt as WpPrompt) : {};
}

export default function WaitpointsPage() {
  const { data, isLoading, isError } = useWaitpoints();
  const { data: jobsData } = useJobs();
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [draftText, setDraftText] = useState('');
  const [savingLetter, setSavingLetter] = useState(false);
  const waitpoints = data?.waitpoints ?? [];

  const jobById = useMemo(() => {
    const m = new Map<string, Job>();
    for (const j of jobsData?.jobs ?? []) m.set(j.id, j);
    return m;
  }, [jobsData]);

  async function resolve(wp: Waitpoint) {
    if (busy) return;
    setBusy(wp.id);
    const id = toast.loading(wp.kind === 'SOLVE_CAPTCHA' || wp.kind === 'ANSWER_QUESTION' ? 'Fortsätter workern…' : 'Skickar ansökan…');
    try {
      const res = await fetch('/api/waitpoints/resolve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: wp.id, resolution: { confirmed: true } }),
      });
      const json = await res.json().catch(() => ({ success: false }));
      if (res.status === 409) {
        toast.error('Redan slutförd eller utgången — uppdaterar.', { id });
      } else if (!json.success) {
        toast.error(json.error ?? 'Kunde inte slutföra.', { id });
      } else {
        toast.success(wp.kind === 'SOLVE_CAPTCHA' || wp.kind === 'ANSWER_QUESTION' ? 'Klart — workern fortsätter.' : 'Godkänt — agenten skickar ansökan.', { id });
      }
      await queryClient.invalidateQueries({ queryKey: ['waitpoints'] });
    } catch {
      toast.error('Kunde inte slutföra.', { id });
    } finally {
      setBusy(null);
    }
  }

  async function saveLetter(job: Job | undefined) {
    const app = job?.applications?.[0];
    if (!app) return;
    setSavingLetter(true);
    try {
      const res = await fetch('/api/apply/letter', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ applicationId: app.id, coverLetter: draftText }),
      });
      const json = await res.json().catch(() => ({ success: false }));
      if (!res.ok || !json.success) throw new Error(json.error || 'Kunde inte spara brevet.');
      toast.success('Brevet sparat.');
      setEditing(null);
      await queryClient.invalidateQueries();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Kunde inte spara brevet.');
    } finally {
      setSavingLetter(false);
    }
  }

  return (
    <div className="mx-auto max-w-3xl px-5 py-10 sm:px-8">
      <PageHeader
        eyebrow="Human-in-the-loop"
        title="Blockers"
        description="Här hamnar bara det autopiloten inte legitimt kan lösa själv: CAPTCHA, BankID/2FA, login, saknad sann information eller osäker submit."
      />

      {isError ? (
        <EmptyState icon={BellRing} title="Kunde inte läsa åtgärdslistan" description="Försök igen om en stund." />
      ) : isLoading ? (
        <div className="space-y-2">
          {Array.from({ length: 3 }).map((_, i) => <Skeleton key={i} className="h-20 w-full" />)}
        </div>
      ) : waitpoints.length === 0 ? (
        <EmptyState icon={BellRing} title="Inget väntar på dig" description="När agenten har en ansökan redo att skicka visas den här för granskning." />
      ) : (
        <ul className="space-y-3">
          {waitpoints.map((wp) => {
            const p = parsePrompt(wp.prompt);
            const job = jobById.get(wp.job_key);
            const letter = job?.applications?.[0]?.cover_letter?.trim() || '';
            const applyUrl = p.applyUrl || job?.apply_target || job?.url || '';
            const liveViewUrl = p.liveViewUrl || '';
            const isOpen = open === wp.id;
            return (
              <li key={wp.id} className={cn('overflow-hidden rounded-xl border bg-card', wp.kind === 'SOLVE_CAPTCHA' ? 'border-destructive/40' : 'border-border')}>
                {/* Header — always visible */}
                <div className="flex items-start justify-between gap-4 p-4">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge variant={wp.kind === 'SOLVE_CAPTCHA' ? 'destructive' : 'default'}>
                        {KIND_LABEL[wp.kind] ?? wp.kind}
                      </Badge>
                      <span className="text-xs text-muted-foreground">
                        {new Date(wp.created_at).toLocaleString('sv-SE', { dateStyle: 'medium', timeStyle: 'short' })}
                      </span>
                    </div>
                    <p className="mt-1.5 truncate text-sm font-medium text-foreground">
                      {job ? job.title : (p.summary || [p.provider, p.applyUrl].filter(Boolean).join(' · ') || 'Ansökan behöver åtgärd')}
                    </p>
                    {job && (
                      <p className="flex items-center gap-2 truncate text-xs text-muted-foreground">
                        <span className="inline-flex items-center gap-1"><Briefcase className="size-3" aria-hidden="true" />{job.company}</span>
                        {job.location && <span className="inline-flex items-center gap-1"><MapPin className="size-3" aria-hidden="true" />{job.location}</span>}
                      </p>
                    )}
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
                    {liveViewUrl && (
                      <Button variant="outline" size="sm" onClick={() => window.open(liveViewUrl, '_blank', 'noopener,noreferrer')}>
                        <ExternalLink className="size-3.5" aria-hidden="true" /> Live browser
                      </Button>
                    )}
                    <Button variant="outline" size="sm" onClick={() => setOpen(isOpen ? null : wp.id)}>
                      Granska <ChevronDown className={cn('size-4 transition-transform', isOpen && 'rotate-180')} aria-hidden="true" />
                    </Button>
                    <Button size="sm" disabled={busy === wp.id} onClick={() => resolve(wp)}>
                      {busy === wp.id ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <Check className="size-4" aria-hidden="true" />}
                      {ACTION_LABEL[wp.kind] ?? 'Slutför'}
                    </Button>
                  </div>
                </div>

                {/* Review body — what the agent will submit */}
                {isOpen && (
                  <div className="space-y-4 border-t border-border bg-muted/20 px-4 py-4">
                    {p.summary && (
                      <>
                        <p className="text-sm text-foreground/90">{p.summary}</p>
                        <Separator className="my-3" />
                      </>
                    )}

                    {wp.kind === 'SOLVE_CAPTCHA' && liveViewUrl && (
                      <Alert variant="destructive">
                        <AlertTitle>CAPTCHA-hantering</AlertTitle>
                        <AlertDescription>
                          Lös CAPTCHA i den öppna live-browsern. När sidan har släppt igenom dig, tryck Klar, fortsätt här.
                        </AlertDescription>
                        <div className="mt-3 flex flex-wrap gap-2">
                          <Button size="sm" variant="outline" onClick={() => window.open(liveViewUrl, '_blank', 'noopener,noreferrer')}>
                            <ExternalLink className="size-3.5" aria-hidden="true" /> Öppna live browser
                          </Button>
                          <Button size="sm" disabled={busy === wp.id} onClick={() => resolve(wp)}>
                            {busy === wp.id ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <Check className="size-4" aria-hidden="true" />}
                            Klar, fortsätt
                          </Button>
                        </div>
                      </Alert>
                    )}

                    {wp.kind !== 'SOLVE_CAPTCHA' && liveViewUrl && (
                      <Alert variant="info">
                        <AlertTitle>Live browser</AlertTitle>
                        <AlertDescription>
                          Fortsätt i samma inloggade browser-session. När steget är klart, tryck {ACTION_LABEL[wp.kind] ?? 'Klar'}.
                        </AlertDescription>
                        <div className="mt-3">
                          <Button size="sm" variant="outline" onClick={() => window.open(liveViewUrl, '_blank', 'noopener,noreferrer')}>
                            <ExternalLink className="size-3.5" aria-hidden="true" /> Öppna live browser
                          </Button>
                        </div>
                      </Alert>
                    )}

                    {(p.provider || (p.stageReport && p.stageReport.length > 0)) && (
                      <section>
                        <h3 className="mb-1.5 flex items-center gap-1.5 text-xs font-medium uppercase tracking-[0.12em] text-muted-foreground">
                          <Globe className="size-3.5" aria-hidden="true" /> Workerns väg
                        </h3>
                        <div className="rounded-lg border border-border bg-card p-3 text-sm">
                          {p.provider && <p className="font-medium">{p.provider}</p>}
                          {p.stageReport && p.stageReport.length > 0 && (
                            <ol className="mt-2 space-y-1.5">
                              {p.stageReport.map((s) => (
                                <li key={`${s.step}-${s.url}`} className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                                  <span className="font-medium text-foreground">Steg {s.step}</span>
                                  <span>{s.pageKind}</span>
                                  <span>{s.fields} fält</span>
                                  <span>{s.uploads} uppladdning(ar)</span>
                                  {s.missing > 0 && <span className="text-amber-700">{s.missing} saknas</span>}
                                </li>
                              ))}
                            </ol>
                          )}
                        </div>
                      </section>
                    )}

                    {p.missing && p.missing.length > 0 && (
                      <section>
                        <h3 className="mb-1.5 flex items-center gap-1.5 text-xs font-medium uppercase tracking-[0.12em] text-muted-foreground">
                          <AlertTriangle className="size-3.5" aria-hidden="true" /> Behöver inmatning
                        </h3>
                        <dl className="divide-y divide-border rounded-lg border border-amber-200 bg-amber-50/70 text-sm">
                          {p.missing.map((m, i) => (
                            <div key={i} className="flex gap-3 p-2.5">
                              <dt className="w-1/3 shrink-0 text-amber-900">{m.label}</dt>
                              <dd className="min-w-0 flex-1 break-words text-amber-950">
                                {m.reason}{m.required ? ' · obligatoriskt' : ''}
                              </dd>
                            </div>
                          ))}
                        </dl>
                      </section>
                    )}

                    {job?.description && (
                      <section>
                        <h3 className="mb-1.5 text-xs font-medium uppercase tracking-[0.12em] text-muted-foreground">Jobbeskrivning</h3>
                        <p className="rounded-lg border border-border bg-card p-3 text-sm leading-relaxed text-foreground/90">
                          {job.description.slice(0, 500)}{job.description.length > 500 ? '…' : ''}
                        </p>
                      </section>
                    )}

                    {letter && (
                      <section>
                        <div className="mb-1.5 flex items-center justify-between gap-2">
                          <h3 className="flex items-center gap-1.5 text-xs font-medium uppercase tracking-[0.12em] text-muted-foreground">
                            <FileText className="size-3.5" aria-hidden="true" /> Personligt brev som skickas
                          </h3>
                          {editing !== wp.id && (
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={() => {
                                setEditing(wp.id);
                                setDraftText(letter);
                              }}
                            >
                              <PenLine className="size-3.5" /> Ändra
                            </Button>
                          )}
                        </div>
                        {editing === wp.id ? (
                          <div className="space-y-2">
                            <textarea
                              value={draftText}
                              onChange={(e) => setDraftText(e.target.value)}
                              rows={12}
                              className="w-full resize-y rounded-lg border border-border bg-card p-3 text-sm leading-relaxed"
                            />
                            <div className="flex gap-2">
                              <Button size="sm" disabled={savingLetter} onClick={() => saveLetter(job)}>
                                {savingLetter ? <Loader2 className="size-4 animate-spin" /> : <Check className="size-4" />} Spara brev
                              </Button>
                              <Button variant="outline" size="sm" disabled={savingLetter} onClick={() => setEditing(null)}>
                                Avbryt
                              </Button>
                            </div>
                          </div>
                        ) : (
                          <div className="max-h-60 overflow-auto whitespace-pre-wrap rounded-lg border border-border bg-card p-3 text-sm leading-relaxed text-foreground/90">
                            {letter}
                          </div>
                        )}
                      </section>
                    )}

                    {p.filled && p.filled.length > 0 && (
                      <section>
                        <h3 className="mb-1.5 text-xs font-medium uppercase tracking-[0.12em] text-muted-foreground">Förifyllda svar</h3>
                        <dl className="divide-y divide-border rounded-lg border border-border bg-card text-sm">
                          {p.filled.map((f, i) => (
                            <div key={i} className="flex gap-3 p-2.5">
                              <dt className="w-1/3 shrink-0 text-muted-foreground">{f.label}</dt>
                              <dd className="min-w-0 flex-1 break-words">{f.value}</dd>
                            </div>
                          ))}
                        </dl>
                      </section>
                    )}

                    {applyUrl && (
                      <a
                        href={applyUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 text-sm text-brand hover:underline"
                      >
                        Öppna annonsen <ExternalLink className="size-3.5" aria-hidden="true" />
                      </a>
                    )}

                    {!job && !p.summary && (
                      <p className="text-sm text-muted-foreground">
                        Inga ytterligare detaljer sparades för detta ärende (jobb {wp.job_key}).
                      </p>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
