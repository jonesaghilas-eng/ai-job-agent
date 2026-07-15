'use client';

import { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  Briefcase,
  MapPin,
  Target,
  AlertTriangle,
  RotateCcw,
  Check,
  X,
  ExternalLink,
  Send,
  Loader2,
  PenLine,
  Copy,
  FileText,
  ArrowUpRight,
} from 'lucide-react';
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetDescription,
} from '@/components/ui/sheet';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { StatusPill } from './status-pill';
import { WorkerReportCard } from './worker-report-card';
import {
  latestWorkerReport,
  missingInfoEvents,
  errorDetail,
  statusLabel,
  taskStatusLabel,
  eventTitle,
  eventDetail,
  stripEmoji,
} from './utils';
import { parseStrategy, type Job, type ApplyTask } from '@/lib/api';

export function JobDrawer({
  job,
  task,
  profileRequests,
  onClose,
}: {
  job: Job | null;
  task: ApplyTask | null;
  profileRequests: { key: string; label: string }[];
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [drafting, setDrafting] = useState(false);
  const [localLetter, setLocalLetter] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [draftText, setDraftText] = useState('');
  const [savingLetter, setSavingLetter] = useState(false);
  const [descriptionState, setDescriptionState] = useState({ jobId: '', text: '' });
  const fullDescription = job?.id === descriptionState.jobId ? descriptionState.text : '';
  const strategy = job ? parseStrategy(job.strategy_json) : null;

  // Fetch full description on-demand (the list API excludes it to keep payload small).
  useEffect(() => {
    if (!job?.id) return;
    const jobId = job.id;
    let cancelled = false;
    fetch(`/api/jobs/${jobId}`)
      .then((r) => r.json())
      .then((d) => {
        if (!cancelled && d?.job?.description) setDescriptionState({ jobId, text: d.job.description });
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [job?.id]);

  const app = job?.applications?.[0];
  const letter = localLetter ?? (app?.cover_letter?.trim() || '');
  const isEmail = job?.apply_method === 'EMAIL' && Boolean(job.apply_target);
  const applyHref = job?.apply_target || job?.url || '';
  const canReject = job ? !['REJECTED', 'DISCARDED', 'APPLIED', 'APPROVED'].includes(job.status) : false;
  const hasWorkerProblem = Boolean(job?.latest_error) || job?.status === 'FAILED';
  const submitUnverified = job?.status === 'SUBMIT_UNVERIFIED';
  const canRetryWorker = Boolean(job && !['APPLIED', 'REJECTED', 'DISCARDED'].includes(job.status) && (hasWorkerProblem || job.status === 'APPROVED'));
  const report = latestWorkerReport(job);
  const infoRequestsForJob = missingInfoEvents(job);
  const globalRequestLabels = profileRequests.map((r) => r.label);

  const saveLetter = async () => {
    if (!app) return;
    setSavingLetter(true);
    try {
      const res = await fetch('/api/apply/letter', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ applicationId: app.id, coverLetter: draftText }),
      });
      if (!res.ok) throw new Error();
      setLocalLetter(draftText);
      setEditing(false);
      toast.success('Brevet sparat.');
      await queryClient.invalidateQueries();
    } catch {
      toast.error('Kunde inte spara brevet.');
    } finally {
      setSavingLetter(false);
    }
  };

  const copyLetter = async () => {
    if (!letter) return;
    try {
      await navigator.clipboard.writeText(letter);
      toast.success('Brevet kopierat — klistra in i ansökan.');
    } catch {
      toast.error('Kunde inte kopiera.');
    }
  };

  const generateDraft = async () => {
    if (!job) return;
    setDrafting(true);
    try {
      const res = await fetch('/api/apply/draft', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jobId: job.id }),
      });
      const data = await res.json().catch(() => ({ success: false }));
      if (res.ok && data.success) {
        setLocalLetter(data.letter);
        toast.success('Utkast skapat.');
        await queryClient.invalidateQueries();
      } else {
        toast.error(data.error ?? 'Kunde inte skapa utkast.');
      }
    } finally {
      setDrafting(false);
    }
  };

  // Apply to THIS job: drafts a letter if missing, then sends (email) or queues
  // it for the browser agent (form/external). One button, any job.
  const applyOne = async () => {
    if (!job) return;
    setBusy(true);
    const id = toast.loading('Ansöker…');
    try {
      const res = await fetch(isEmail ? '/api/apply/one' : '/api/v1/commands', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(isEmail
          ? { jobId: job.id }
          : { command: 'APPLY', payload: { jobIds: [job.id], mode: 'FULL_AUTOPILOT', speedProfile: 'AGGRESSIVE_HUMAN' } }),
      });
      const json = await res.json().catch(() => ({ success: false }));
      if (!res.ok || !json.success) {
        toast.error(json.error ?? 'Kunde inte ansöka.', { id });
      } else if (isEmail && json.status === 'sent') {
        toast.success('Ansökan skickad (mejl).', { id });
        await queryClient.invalidateQueries();
        onClose();
      } else if (!isEmail || json.status === 'queued_browser') {
        toast.success('Autopilot startad — workern fyller, skickar och verifierar.', { id });
        await queryClient.invalidateQueries();
        onClose();
      } else if (json.status === 'needs_email_setup') {
        toast.error(json.detail ?? 'Anslut Gmail eller aktivera Gmail API för att skicka mejlansökningar.', { id });
      } else if (json.status === 'no_draft') {
        toast.error(json.detail ? `Kunde inte skapa utkast: ${json.detail}` : 'Kunde inte skapa utkast.', { id });
      } else if (json.status === 'skipped') {
        toast.info('Jobbet är redan hanterat.', { id });
      } else {
        toast.error(json.detail ?? 'Kunde inte ansöka.', { id });
      }
    } finally {
      setBusy(false);
    }
  };

  const retryWorker = async () => {
    if (!job) return;
    setBusy(true);
    const id = toast.loading('Återköar ansökan…');
    try {
      const res = await fetch('/api/apply/retry', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jobId: job.id }),
      });
      const json = await res.json().catch(() => ({ success: false }));
      if (res.ok && json.success) {
        toast.success('Återköad — workern tar upp jobbet igen.', { id });
        await queryClient.invalidateQueries();
        onClose();
      } else {
        toast.error(json.error ?? 'Kunde inte återköa.', { id });
      }
    } catch {
      toast.error('Kunde inte återköa.', { id });
    } finally {
      setBusy(false);
    }
  };

  const act = async (action: 'APPROVE' | 'REJECT') => {
    if (!job) return;
    setBusy(true);
    try {
      const res = await fetch('/api/apply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jobId: job.id, action, applicationId: app?.id }),
      });
      if (res.ok) {
        toast.success(action === 'APPROVE' ? 'Marked as applied.' : 'Rejected.');
        await queryClient.invalidateQueries();
        onClose();
      } else {
        toast.error('Could not update.');
      }
    } finally {
      setBusy(false);
    }
  };

  const recordOutcome = async (outcome: 'interview' | 'rejection') => {
    if (!job) return;
    setBusy(true);
    try {
      const res = await fetch('/api/outcomes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jobKey: job.id, outcome }),
      });
      const json = await res.json().catch(() => ({ success: false }));
      if (json.success) {
        toast.success(outcome === 'interview' ? 'Intervju inloggad' : 'Avslag inloggat.');
        await queryClient.invalidateQueries();
        onClose();
      } else {
        toast.error(json.error ?? 'Could not record outcome.');
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <Sheet open={Boolean(job)} onOpenChange={(o) => !o && onClose()}>
      <SheetContent side="right" className="flex w-full flex-col gap-0 p-0 sm:max-w-xl">
        {job && (
          <>
            <SheetHeader className="border-b border-border px-6 py-5">
              <SheetTitle className="font-display text-2xl leading-tight">{stripEmoji(job.title)}</SheetTitle>
              <SheetDescription className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <span className="flex items-center gap-1"><Briefcase className="size-4" aria-hidden="true" />{stripEmoji(job.company)}</span>
                {job.location && <span className="flex items-center gap-1"><MapPin className="size-4" aria-hidden="true" />{job.location}</span>}
                {job.score !== null && <Badge variant="secondary">{Math.round(job.score * 100)}% match</Badge>}
              </SheetDescription>
            </SheetHeader>

            <div className="flex-1 space-y-6 overflow-y-auto px-6 py-5">
              <section className="rounded-lg border border-border bg-muted/30 p-4 text-sm">
                <div className="mb-2 flex items-center justify-between gap-3">
                  <h3 className="flex items-center gap-2 text-xs font-medium uppercase tracking-[0.12em] text-muted-foreground">
                    <Target className="size-4" aria-hidden="true" /> Uppdrag
                  </h3>
                  <StatusPill status={job.status} label={statusLabel(job.status)} />
                </div>
                <p className="font-medium">Mål: fyll formuläret, bifoga CV, skicka och verifiera mottagning.</p>
                <div className="mt-3 grid gap-2 sm:grid-cols-3">
                  <div>
                    <p className="text-xs text-muted-foreground">Worker-status</p>
                    <p className="truncate">{task ? taskStatusLabel(task.status, task.phase) : 'Ingen aktiv task'}</p>
                  </div>
                  <div>
                    <p className="text-xs text-muted-foreground">Försök</p>
                    <p>{task?.attempt_count ?? 0}</p>
                  </div>
                  <div>
                    <p className="text-xs text-muted-foreground">Provider</p>
                    <p>{task?.provider ?? job.apply_method ?? 'Generic'}</p>
                  </div>
                </div>
                {task?.last_error && <p className="mt-2 text-xs text-muted-foreground">Senaste hinder: {task.last_error}</p>}
              </section>

              {(infoRequestsForJob.length > 0 || globalRequestLabels.length > 0) && (
                <section className="rounded-lg border border-amber-300 bg-amber-50 p-4 text-sm">
                  <div className="mb-1 flex items-center gap-2 font-medium text-amber-950">
                    <AlertTriangle className="size-4" aria-hidden="true" />
                    Information som gör agenten bättre
                  </div>
                  {infoRequestsForJob.length > 0 ? (
                    <div className="space-y-2 text-amber-900">
                      {infoRequestsForJob.map((request) => (
                        <p key={`${request.at}-${request.label}`}>{request.label}</p>
                      ))}
                    </div>
                  ) : (
                    <p className="text-amber-900">Det finns öppna profilfrågor som kan hjälpa kommande ansökningar.</p>
                  )}
                  <div className="mt-3 flex flex-wrap gap-1.5">
                    {(infoRequestsForJob.flatMap((r) => r.fields.map((f) => f.label)).length
                      ? infoRequestsForJob.flatMap((r) => r.fields.map((f) => f.label))
                      : globalRequestLabels
                    ).slice(0, 10).map((label) => <Badge key={label} variant="outline">{label}</Badge>)}
                  </div>
                  <Button className="mt-3" size="sm" variant="outline" render={<a href="/profile" />}>
                    Fyll i i profilen <ArrowUpRight className="size-4" aria-hidden="true" />
                  </Button>
                </section>
              )}

              {report && (
                <WorkerReportCard report={report} />
              )}

              {submitUnverified && (
                <section className="rounded-lg border border-amber-300 bg-amber-50 p-4 text-sm">
                  <div className="mb-1 flex items-center gap-2 font-medium text-amber-950">
                    <AlertTriangle className="size-4" aria-hidden="true" />
                    Submit osäker
                  </div>
                  <p className="text-amber-900">
                    Workern klickade submit men hittade ingen bekräftelsesida eller bekräftelsetext. Det här jobbet räknas inte som bekräftat ansökt förrän portalen eller arbetsgivaren bekräftar.
                  </p>
                  <div className="mt-3 flex flex-wrap gap-2">
                    {applyHref && (
                      <Button variant="outline" size="sm" render={<a href={applyHref} target="_blank" rel="noreferrer" />}>
                        Kontrollera portal <ExternalLink className="size-4" aria-hidden="true" />
                      </Button>
                    )}
                    <Button size="sm" disabled={busy} onClick={retryWorker}>
                      {busy ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <RotateCcw className="size-4" aria-hidden="true" />}
                      Försök igen
                    </Button>
                  </div>
                </section>
              )}

              {hasWorkerProblem && (
                <section className="rounded-lg border border-destructive/30 bg-destructive/5 p-4 text-sm">
                  <div className="mb-1 flex items-center gap-2 font-medium text-destructive">
                    <AlertTriangle className="size-4" aria-hidden="true" />
                    Workern fastnade
                  </div>
                  <p className="text-muted-foreground">{errorDetail(job.latest_error) || job.last_error || 'Okänt worker-fel.'}</p>
                  <Button size="sm" className="mt-3" disabled={busy} onClick={retryWorker}>
                    {busy ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <RotateCcw className="size-4" aria-hidden="true" />}
                    Återställ & kör igen
                  </Button>
                </section>
              )}

              {strategy && (
                <section>
                  <h3 className="mb-2 flex items-center gap-2 text-xs font-medium uppercase tracking-[0.12em] text-muted-foreground">
                    <Target className="size-4" aria-hidden="true" /> Agent strategy
                  </h3>
                  <div className="space-y-3 rounded-lg border border-border bg-muted/40 p-4 text-sm">
                    {strategy.candidate_angle && (
                      <p className="leading-relaxed"><span className="font-medium">Angle: </span>{strategy.candidate_angle}</p>
                    )}
                    {strategy.employer_wants && strategy.employer_wants.length > 0 && (
                      <ul className="list-inside list-disc space-y-0.5 leading-relaxed text-muted-foreground">
                        {strategy.employer_wants.map((w, i) => <li key={i}>{w}</li>)}
                      </ul>
                    )}
                    {strategy.key_points && strategy.key_points.length > 0 && (
                      <div className="flex flex-wrap gap-1.5">
                        {strategy.key_points.map((p, i) => <Badge key={i} variant="outline">{p}</Badge>)}
                      </div>
                    )}
                  </div>
                </section>
              )}

              {job.recent_events && job.recent_events.length > 0 && (
                <section>
                  <h3 className="mb-2 text-xs font-medium uppercase tracking-[0.12em] text-muted-foreground">Ansökningsrapport</h3>
                  <ul className="space-y-1.5 rounded-lg border border-border bg-muted/30 p-3 text-sm">
                    {job.recent_events.slice(0, 8).map((event, index) => {
                      const detail = eventDetail(event);
                      return (
                        <li key={`${event.type}-${event.occurred_at}-${index}`} className="flex gap-3">
                          <span className="w-28 shrink-0 text-xs text-muted-foreground">
                            {new Date(event.occurred_at).toLocaleString('sv-SE', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="font-medium">{eventTitle(event)}</span>
                            {detail && <span className="text-muted-foreground"> · {detail}</span>}
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                </section>
              )}

              <section>
                <h3 className="mb-2 text-xs font-medium uppercase tracking-[0.12em] text-muted-foreground">Job description</h3>
                <div className="rounded-lg border border-border bg-muted/40 p-4 text-sm leading-relaxed text-foreground/90">
                  {fullDescription ? (
                    <>{fullDescription.slice(0, 700)}{fullDescription.length > 700 ? '…' : ''}</>
                  ) : (
                    <span className="text-muted-foreground">Laddar…</span>
                  )}
                  <a href={job.url} target="_blank" rel="noreferrer" className="ml-2 inline-flex items-center gap-1 text-brand hover:underline">
                    Full ad <ArrowUpRight className="size-3" aria-hidden="true" />
                  </a>
                </div>
              </section>

              <section>
                <div className="mb-2 flex items-center justify-between">
                  <h3 className="flex items-center gap-2 text-xs font-medium uppercase tracking-[0.12em] text-muted-foreground">
                    <FileText className="size-4" aria-hidden="true" /> Cover letter
                  </h3>
                  {letter && !editing && (
                    <div className="flex gap-1.5">
                      <Button variant="outline" size="sm" onClick={() => { setDraftText(letter); setEditing(true); }} className="h-7 gap-1.5 px-2 text-xs">
                        <PenLine className="size-3.5" aria-hidden="true" /> Ändra
                      </Button>
                      <Button variant="outline" size="sm" onClick={copyLetter} className="h-7 gap-1.5 px-2 text-xs">
                        <Copy className="size-3.5" aria-hidden="true" /> Copy
                      </Button>
                    </div>
                  )}
                </div>
                {editing ? (
                  <div className="space-y-2">
                    <textarea
                      value={draftText}
                      onChange={(e) => setDraftText(e.target.value)}
                      rows={14}
                      className="w-full resize-y rounded-lg border border-border bg-card p-4 text-sm leading-relaxed"
                    />
                    <div className="flex gap-2">
                      <Button size="sm" disabled={savingLetter} onClick={saveLetter}>
                        {savingLetter ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <Check className="size-4" aria-hidden="true" />} Spara brev
                      </Button>
                      <Button variant="outline" size="sm" disabled={savingLetter} onClick={() => setEditing(false)}>Avbryt</Button>
                    </div>
                  </div>
                ) : letter ? (
                  <div className="whitespace-pre-wrap rounded-lg border border-border bg-card p-5 text-sm leading-relaxed text-foreground/90">
                    {letter}
                  </div>
                ) : (
                  <div className="space-y-3 rounded-lg border border-dashed border-border bg-muted/30 p-5 text-sm text-muted-foreground">
                    <p>No draft yet for this role. Generate one — grounded in your CV and profile — then send or copy it.</p>
                    <Button size="sm" disabled={drafting} onClick={generateDraft}>
                      {drafting ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <PenLine className="size-4" aria-hidden="true" />}
                      {drafting ? 'Genererar…' : 'Generera utkast'}
                    </Button>
                  </div>
                )}
              </section>
            </div>

            <div className="flex flex-wrap items-center gap-3 border-t border-border px-6 py-4">
              {/* Always-available manual path so a draft is never a dead-end. */}
              {applyHref && job.status !== 'APPLIED' && (
                <Button variant="outline" disabled={busy} render={<a href={applyHref} target="_blank" rel="noreferrer" />}>
                  <ExternalLink aria-hidden="true" /> Open posting
                </Button>
              )}
              <div className="ml-auto flex flex-wrap items-center gap-3">
                {canReject && (
                  <Button variant="ghost" size="sm" disabled={busy} onClick={() => act('REJECT')}>
                    <X aria-hidden="true" /> Avböj
                  </Button>
                )}
                {/* Primary: actually apply — drafts if needed, then sends (email) or
                    hands form/external to the browser agent. */}
                {!['APPLIED', 'APPROVED', 'REJECTED', 'DISCARDED'].includes(job.status) && (
                  <>
                    <Button variant="ghost" size="sm" disabled={busy} onClick={() => act('APPROVE')} title="Markera som ansökt manuellt">
                      Markera ansökt
                    </Button>
                    <Button disabled={busy} onClick={applyOne}>
                      <Send aria-hidden="true" /> {isEmail ? 'Skicka ansökan' : 'Ansök'}
                    </Button>
                  </>
                )}
                {job.status === 'APPROVED' && (
                  <>
                    <span className="text-xs text-muted-foreground">
                      Vald för webb-agenten. Den fyller formuläret och öppnar en waitpoint om något kräver dig.
                    </span>
                    {canRetryWorker && (
                      <Button variant="outline" size="sm" disabled={busy} onClick={retryWorker}>
                        {busy ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <RotateCcw className="size-4" aria-hidden="true" />}
                        Kör igen
                      </Button>
                    )}
                  </>
                )}
                {job.status === 'APPLIED' && (
                  <>
                    {job.submission_verification === 'HISTORICAL_UNVERIFIED' && (
                      <span className="text-xs text-amber-700">Migrerad historisk status — ingen lokal portal- eller Gmail-verifiering finns.</span>
                    )}
                    <span className="text-xs text-muted-foreground">Hörde du tillbaka?</span>
                    <Button variant="outline" disabled={busy} onClick={() => recordOutcome('rejection')}>
                      <X aria-hidden="true" /> Avslag
                    </Button>
                    <Button disabled={busy} onClick={() => recordOutcome('interview')}>
                      <Check aria-hidden="true" /> Intervju
                    </Button>
                  </>
                )}
              </div>
            </div>
          </>
        )}
      </SheetContent>
    </Sheet>
  );
}
