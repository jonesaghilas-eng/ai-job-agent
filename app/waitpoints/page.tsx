'use client';

import { useMemo, useState } from 'react';
import { BellRing, Briefcase, MapPin, FileText, ExternalLink, ChevronDown, Check, PenLine, Loader2 } from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { useWaitpoints, useJobs, type Waitpoint, type Job } from '@/lib/api';
import { PageHeader } from '@/components/ui/page-header';
import { EmptyState } from '@/components/ui/empty-state';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';

const KIND_LABEL: Record<string, string> = {
  APPROVE_DRAFT: 'Approve draft',
  ANSWER_QUESTION: 'Answer question',
  SOLVE_CAPTCHA: 'Solve CAPTCHA',
  CONFIRM_SUBMIT: 'Confirm & submit',
};

const ACTION_LABEL: Record<string, string> = {
  APPROVE_DRAFT: 'Approve',
  ANSWER_QUESTION: 'Mark answered',
  SOLVE_CAPTCHA: 'Done',
  CONFIRM_SUBMIT: 'Approve & submit',
};

interface WpPrompt {
  summary?: string;
  applyUrl?: string | null;
  filled?: { label: string; value: string }[];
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
    const id = toast.loading('Submitting…');
    try {
      const res = await fetch('/api/waitpoints/resolve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: wp.id, resolution: { confirmed: true } }),
      });
      const json = await res.json().catch(() => ({ success: false }));
      if (res.status === 409) {
        toast.error('Already resolved or expired — refreshing.', { id });
      } else if (!json.success) {
        toast.error(json.error ?? 'Failed to resolve.', { id });
      } else {
        toast.success('Approved — the agent will submit.', { id });
      }
      await queryClient.invalidateQueries({ queryKey: ['waitpoints'] });
    } catch {
      toast.error('Failed to resolve.', { id });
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
        title="Review & approve"
        description="The agent pauses here before anything is submitted. Read the job and exactly what it will send, then approve — nothing goes out without you."
      />

      {isError ? (
        <EmptyState icon={BellRing} title="Couldn't load the review queue" description="Please try again in a moment." />
      ) : isLoading ? (
        <div className="space-y-2">
          {Array.from({ length: 3 }).map((_, i) => <Skeleton key={i} className="h-20 w-full" />)}
        </div>
      ) : waitpoints.length === 0 ? (
        <EmptyState icon={BellRing} title="Nothing waiting on you" description="When the agent has an application ready to submit, it'll show up here to review." />
      ) : (
        <ul className="space-y-3">
          {waitpoints.map((wp) => {
            const p = parsePrompt(wp.prompt);
            const job = jobById.get(wp.job_key);
            const letter = job?.applications?.[0]?.cover_letter?.trim() || '';
            const applyUrl = p.applyUrl || job?.apply_target || job?.url || '';
            const isOpen = open === wp.id;
            return (
              <li key={wp.id} className="overflow-hidden rounded-xl border border-border bg-card">
                {/* Header — always visible */}
                <div className="flex items-start justify-between gap-4 p-4">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <Badge variant={wp.kind === 'SOLVE_CAPTCHA' ? 'destructive' : 'default'}>
                        {KIND_LABEL[wp.kind] ?? wp.kind}
                      </Badge>
                      <span className="text-xs text-muted-foreground">
                        {new Date(wp.created_at).toLocaleString('en', { dateStyle: 'medium', timeStyle: 'short' })}
                      </span>
                    </div>
                    <p className="mt-1.5 truncate text-sm font-medium text-foreground">
                      {job ? job.title : (p.summary ?? `Job ${wp.job_key}`)}
                    </p>
                    {job && (
                      <p className="flex items-center gap-2 truncate text-xs text-muted-foreground">
                        <span className="inline-flex items-center gap-1"><Briefcase className="size-3" />{job.company}</span>
                        {job.location && <span className="inline-flex items-center gap-1"><MapPin className="size-3" />{job.location}</span>}
                      </p>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <Button variant="outline" size="sm" onClick={() => setOpen(isOpen ? null : wp.id)}>
                      Review <ChevronDown className={cn('size-4 transition-transform', isOpen && 'rotate-180')} />
                    </Button>
                    <Button size="sm" disabled={busy === wp.id} onClick={() => resolve(wp)}>
                      <Check className="size-4" /> {ACTION_LABEL[wp.kind] ?? 'Resolve'}
                    </Button>
                  </div>
                </div>

                {/* Review body — what the agent will submit */}
                {isOpen && (
                  <div className="space-y-4 border-t border-border bg-muted/20 px-4 py-4">
                    {p.summary && <p className="text-sm text-foreground/90">{p.summary}</p>}

                    {job?.description && (
                      <section>
                        <h3 className="mb-1.5 text-xs font-medium uppercase tracking-[0.12em] text-muted-foreground">Job</h3>
                        <p className="rounded-lg border border-border bg-card p-3 text-sm leading-relaxed text-foreground/90">
                          {job.description.slice(0, 500)}{job.description.length > 500 ? '…' : ''}
                        </p>
                      </section>
                    )}

                    {letter && (
                      <section>
                        <div className="mb-1.5 flex items-center justify-between gap-2">
                          <h3 className="flex items-center gap-1.5 text-xs font-medium uppercase tracking-[0.12em] text-muted-foreground">
                            <FileText className="size-3.5" /> Cover letter to be sent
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
                        <h3 className="mb-1.5 text-xs font-medium uppercase tracking-[0.12em] text-muted-foreground">Form answers</h3>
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
                        Open the posting <ExternalLink className="size-3.5" />
                      </a>
                    )}

                    {!job && !p.summary && (
                      <p className="text-sm text-muted-foreground">
                        No extra detail captured for this item (job {wp.job_key}).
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
