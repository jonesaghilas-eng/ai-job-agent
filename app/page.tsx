'use client';

import { useCallback, useEffect, useState } from 'react';
import {
  Play, Loader2, Check, X, Briefcase, FileText, MapPin, KeyRound, ArrowUpRight,
  Target, Send, Mail, Inbox,
} from 'lucide-react';
import Link from 'next/link';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Skeleton } from '@/components/ui/skeleton';
import { EmptyState } from '@/components/ui/empty-state';
import { ScoreRing } from '@/components/ui/score-ring';

type Application = { id: string; cover_letter: string; status: string };
type Job = {
  id: string;
  title: string;
  company: string;
  description: string;
  url: string;
  location: string | null;
  score: number | null;
  status: string;
  strategy_json: string | null;
  apply_method: string | null;
  apply_target: string | null;
  applications: Application[];
};

type Strategy = {
  employer_wants?: string[];
  candidate_angle?: string;
  key_points?: string[];
  tone?: string;
};

function parseStrategy(json: string | null): Strategy | null {
  if (!json) return null;
  try {
    return JSON.parse(json) as Strategy;
  } catch {
    return null;
  }
}

const COLUMNS = [
  { key: 'DRAFTED', label: 'Needs approval', match: ['DRAFTED'], tone: 'info' as const },
  { key: 'APPLIED', label: 'Applied', match: ['APPROVED', 'APPLIED'], tone: 'success' as const },
  { key: 'POOL', label: 'Candidate pool', match: ['SCORED_OLD', 'CANDIDATE_BACKLOG'], tone: 'neutral' as const },
  { key: 'REJECTED', label: 'Rejected', match: ['REJECTED', 'DISCARDED'], tone: 'danger' as const },
];

export default function Dashboard() {
  const [jobs, setJobs] = useState<Job[]>([]);
  const [hasActiveKey, setHasActiveKey] = useState<boolean | null>(null);
  const [loading, setLoading] = useState(true);
  const [running, setRunning] = useState(false);
  const [runStatus, setRunStatus] = useState<string | null>(null);
  const [selected, setSelected] = useState<Job | null>(null);

  const refresh = useCallback(async () => {
    const [jobsRes, keysRes] = await Promise.all([
      fetch('/api/jobs').then((r) => r.json()).catch(() => null),
      fetch('/api/keys').then((r) => r.json()).catch(() => null),
    ]);
    if (jobsRes?.success) setJobs(jobsRes.jobs);
    if (keysRes?.success) setHasActiveKey(keysRes.keys.some((k: { is_active: boolean }) => k.is_active));
    setLoading(false);
  }, []);

  useEffect(() => {
    // refresh() only setStates after awaiting fetch (async) — no render cascade.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void refresh();
  }, [refresh]);

  const runAgent = async () => {
    setRunning(true);
    setRunStatus('Sourcing & drafting…');
    try {
      const res = await fetch('/api/run-agent', { method: 'POST' });
      const data = await res.json();
      if (data.success === false) setRunStatus(data.error?.includes('already') ? 'Already running' : 'Run failed');
      else if (data.llm_configured === false) setRunStatus('No API key configured');
      else setRunStatus(data.status === 'PARTIAL' ? 'Paused — resumes next run' : 'Run complete');
      await refresh();
    } catch {
      setRunStatus('Run failed');
    } finally {
      setRunning(false);
      setTimeout(() => setRunStatus(null), 6000);
    }
  };

  const act = async (jobId: string, action: 'APPROVE' | 'REJECT', applicationId?: string) => {
    const res = await fetch('/api/apply', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jobId, action, applicationId }),
    });
    if (res.ok) {
      setSelected(null);
      await refresh();
    }
  };

  const count = (match: string[]) => jobs.filter((j) => match.includes(j.status)).length;
  const metrics = [
    { label: 'Sourced', value: jobs.length },
    { label: 'Needs approval', value: count(['DRAFTED']) },
    { label: 'Applied', value: count(['APPROVED', 'APPLIED']) },
    { label: 'Rejected', value: count(['REJECTED', 'DISCARDED']) },
  ];

  return (
    <div className="mx-auto max-w-7xl px-5 py-8 sm:px-8 md:py-10">
      <h1 className="sr-only">Nexus agent command center</h1>

      {/* Command-center hero */}
      <section className="glass glow-primary grid-texture relative mb-6 overflow-hidden p-6 sm:p-8">
        <div className="aura -right-10 -top-16 h-56 w-56" style={{ background: 'var(--color-primary)' }} aria-hidden="true" />
        <div className="aura -bottom-24 left-1/3 h-48 w-48" style={{ background: 'var(--color-accent)' }} aria-hidden="true" />

        <div className="relative flex flex-wrap items-start justify-between gap-5">
          <div className="min-w-0">
            <span className="inline-flex items-center gap-2 rounded-full border border-border bg-surface/60 px-3 py-1 text-xs font-semibold uppercase tracking-wider">
              <span className={`pulse-dot h-2 w-2 rounded-full ${running ? 'bg-primary' : 'bg-accent'}`} aria-hidden="true" />
              <span className={running ? 'text-primary' : 'text-accent'}>{running ? 'Running' : 'Agent online'}</span>
            </span>
            <h2 className="mt-3 text-3xl font-bold tracking-tight">Command center</h2>
            <p className="mt-1.5 text-sm text-muted">
              {running ? 'Sourcing jobs, scoring and drafting applications…' : runStatus ?? 'Idle — ready to run the next sweep.'}
            </p>
          </div>

          <Button onClick={runAgent} disabled={running} size="lg" variant="success" className="shadow-[0_10px_40px_-12px_var(--color-accent)]">
            {running ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Play className="h-4 w-4" aria-hidden="true" />}
            {running ? 'Running' : 'Run agent'}
          </Button>
        </div>

        {/* Headline metrics */}
        <div className="relative mt-7 grid grid-cols-2 gap-x-4 gap-y-5 border-t border-border pt-6 sm:grid-cols-4">
          {metrics.map((m, i) => (
            <div key={m.label} className={i > 0 ? 'sm:border-l sm:border-border sm:pl-4' : ''}>
              <div className="text-3xl font-bold tabular-nums sm:text-4xl">{loading ? '—' : m.value}</div>
              <div className="mt-1 text-xs font-medium uppercase tracking-wide text-faint">{m.label}</div>
            </div>
          ))}
        </div>
      </section>

      {hasActiveKey === false && (
        <Link
          href="/settings"
          className="mb-6 flex items-center gap-3 rounded-xl border border-warning/30 bg-warning/10 px-4 py-3 text-sm text-warning transition-colors hover:bg-warning/15"
        >
          <KeyRound className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span className="flex-1">No active API key — the agent can fetch jobs but can&apos;t score or write letters yet.</span>
          <span className="inline-flex shrink-0 items-center gap-1 font-medium">Add a key <ArrowUpRight className="h-4 w-4" aria-hidden="true" /></span>
        </Link>
      )}

      {/* Pipeline */}
      {loading ? (
        <div className="grid grid-cols-1 gap-5 md:grid-cols-2 lg:grid-cols-4">
          {COLUMNS.map((c) => (
            <div key={c.key} className="space-y-3">
              <Skeleton className="h-6 w-32" />
              <Skeleton className="h-24 w-full" />
              <Skeleton className="h-24 w-full" />
            </div>
          ))}
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-5 md:grid-cols-2 lg:grid-cols-4">
          {COLUMNS.map((column) => {
            const items = jobs.filter((j) => column.match.includes(j.status));
            return (
              <section key={column.key} aria-label={column.label} className="flex flex-col gap-3">
                <h2 className="flex items-center justify-between rounded-lg border border-border bg-surface/60 px-3 py-2 text-xs font-semibold uppercase tracking-wider text-muted">
                  {column.label}
                  <Badge tone={column.tone}>{items.length}</Badge>
                </h2>
                {items.length === 0 ? (
                  <EmptyState icon={Inbox} title="Empty" className="py-7" />
                ) : (
                  items.map((job) => (
                    <button
                      key={job.id}
                      onClick={() => setSelected(job)}
                      className="glass animate-in group w-full cursor-pointer p-4 text-left transition-all duration-200 hover:border-primary/40 hover:shadow-[0_12px_40px_-20px_var(--color-primary)] focus-visible:border-primary"
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0">
                          <h3 className="line-clamp-2 text-sm font-medium leading-snug">{job.title}</h3>
                          <p className="mt-1.5 flex items-center gap-1.5 text-xs text-muted">
                            <Briefcase className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                            <span className="truncate">{job.company}</span>
                          </p>
                          {job.location && (
                            <p className="mt-1 flex items-center gap-1.5 text-xs text-faint">
                              <MapPin className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                              <span className="truncate">{job.location}</span>
                            </p>
                          )}
                        </div>
                        {job.score !== null && <ScoreRing value={job.score} />}
                      </div>
                    </button>
                  ))
                )}
              </section>
            );
          })}
        </div>
      )}

      {selected && (
        <JobModal
          job={selected}
          onClose={() => setSelected(null)}
          onAction={act}
          onApplied={() => {
            setSelected(null);
            void refresh();
          }}
        />
      )}
    </div>
  );
}

function JobModal({
  job,
  onClose,
  onAction,
  onApplied,
}: {
  job: Job;
  onClose: () => void;
  onAction: (jobId: string, action: 'APPROVE' | 'REJECT', applicationId?: string) => void;
  onApplied: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const app = job.applications?.[0];
  const strategy = parseStrategy(job.strategy_json);
  const canReject = !['REJECTED', 'DISCARDED', 'APPLIED'].includes(job.status);
  const isEmail = job.apply_method === 'EMAIL' && Boolean(job.apply_target);

  const sendEmail = async () => {
    setBusy(true);
    setNote(null);
    try {
      const planRes = await fetch(`/api/apply/email?jobId=${encodeURIComponent(job.id)}`).then((r) => r.json());
      if (!planRes.success || planRes.plan?.method !== 'EMAIL') {
        setNote('Could not build the email.');
        return;
      }
      if (planRes.plan.canAutoSend) {
        const sent = await fetch('/api/apply/email', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jobId: job.id }),
        }).then((r) => r.json());
        if (sent.success) onApplied();
        else setNote(sent.error ?? 'Send failed.');
      } else {
        window.open(planRes.plan.mailto, '_blank');
        onAction(job.id, 'APPROVE', app?.id);
        onApplied();
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/65 p-0 backdrop-blur-sm sm:items-center sm:p-4"
      onClick={onClose}
      role="presentation"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={job.title}
        onClick={(e) => e.stopPropagation()}
        className="glass animate-in flex max-h-[92vh] w-full max-w-3xl flex-col overflow-hidden rounded-b-none shadow-[var(--shadow-lg)] sm:max-h-[85vh] sm:rounded-xl"
      >
        <div className="flex items-start justify-between gap-4 border-b border-border p-5 sm:p-6">
          <div className="min-w-0">
            <h2 className="text-lg font-bold leading-tight sm:text-xl">{job.title}</h2>
            <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted">
              <span className="flex items-center gap-1"><Briefcase className="h-4 w-4" aria-hidden="true" /> {job.company}</span>
              {job.location && <span className="flex items-center gap-1"><MapPin className="h-4 w-4" aria-hidden="true" /> {job.location}</span>}
              {job.score !== null && (
                <Badge tone={job.score >= 0.75 ? 'success' : 'info'}>{Math.round(job.score * 100)}% match</Badge>
              )}
            </div>
          </div>
          <Button variant="ghost" size="icon" onClick={onClose} aria-label="Close">
            <X className="h-5 w-5" aria-hidden="true" />
          </Button>
        </div>

        <div className="flex-1 space-y-6 overflow-y-auto p-5 sm:p-6">
          {strategy && (
            <section>
              <h3 className="mb-2 flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-muted">
                <Target className="h-4 w-4" aria-hidden="true" /> Agent strategy
              </h3>
              <div className="space-y-3 rounded-lg border border-border bg-surface-2/50 p-4 text-sm">
                {strategy.candidate_angle && (
                  <p className="leading-relaxed text-foreground/90">
                    <span className="font-medium text-foreground">Angle: </span>{strategy.candidate_angle}
                  </p>
                )}
                {strategy.employer_wants && strategy.employer_wants.length > 0 && (
                  <div>
                    <p className="mb-1 text-xs font-medium uppercase tracking-wide text-faint">Employer wants</p>
                    <ul className="list-inside list-disc space-y-0.5 leading-relaxed text-foreground/90">
                      {strategy.employer_wants.map((w, i) => <li key={i}>{w}</li>)}
                    </ul>
                  </div>
                )}
                {strategy.key_points && strategy.key_points.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {strategy.key_points.map((p, i) => <Badge key={i} tone="info">{p}</Badge>)}
                  </div>
                )}
              </div>
            </section>
          )}

          <section>
            <h3 className="mb-2 text-xs font-semibold uppercase tracking-wider text-muted">Job description</h3>
            <div className="rounded-lg border border-border bg-surface-2/50 p-4 text-sm leading-relaxed text-foreground/90">
              {job.description.slice(0, 600)}{job.description.length > 600 ? '…' : ''}
              <a href={job.url} target="_blank" rel="noreferrer" className="ml-2 inline-flex items-center gap-1 text-primary hover:underline">
                Full ad <ArrowUpRight className="h-3 w-3" aria-hidden="true" />
              </a>
            </div>
          </section>

          {app && (
            <section>
              <h3 className="mb-2 flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-muted">
                <FileText className="h-4 w-4" aria-hidden="true" /> AI-generated cover letter
              </h3>
              <div className="whitespace-pre-wrap rounded-lg border border-accent/20 bg-accent/5 p-5 text-sm leading-relaxed text-foreground/90">
                {app.cover_letter}
              </div>
            </section>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border bg-surface-2/40 p-5 sm:p-6">
          <div className="flex min-w-0 items-center gap-2 text-xs text-muted">
            {job.apply_method && (
              <>
                <span>Apply via</span>
                <Badge tone={isEmail ? 'success' : 'neutral'}>{job.apply_method}</Badge>
                {isEmail && job.apply_target && <code className="truncate text-faint">{job.apply_target}</code>}
              </>
            )}
            {note && <span className="text-danger">{note}</span>}
          </div>
          <div className="flex gap-3">
            {canReject && (
              <Button variant="danger" onClick={() => onAction(job.id, 'REJECT', app?.id)}>
                <X className="h-4 w-4" aria-hidden="true" /> Reject
              </Button>
            )}
            {job.status === 'DRAFTED' && isEmail && (
              <Button variant="success" onClick={sendEmail} disabled={busy}>
                {busy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Send className="h-4 w-4" aria-hidden="true" />}
                {busy ? 'Sending…' : 'Send application'}
              </Button>
            )}
            {job.status === 'DRAFTED' && !isEmail && (
              <>
                <a
                  href={job.apply_target || job.url}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex h-10 cursor-pointer items-center justify-center gap-2 rounded-lg border border-border bg-surface-2 px-4 text-sm font-medium text-foreground transition-colors hover:bg-surface-3"
                >
                  <Mail className="h-4 w-4" aria-hidden="true" /> Open application
                </a>
                <Button variant="success" onClick={() => onAction(job.id, 'APPROVE', app?.id)}>
                  <Check className="h-4 w-4" aria-hidden="true" /> Mark applied
                </Button>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
