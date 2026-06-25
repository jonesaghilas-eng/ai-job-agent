'use client';

import { useState } from 'react';
import { MessagesSquare } from 'lucide-react';
import { toast } from 'sonner';
import { useJobs } from '@/lib/api';
import { PageHeader } from '@/components/ui/page-header';
import { EmptyState } from '@/components/ui/empty-state';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';

type Prep = {
  questions: { question: string; rationale: string; suggested_answer: string }[];
  themes: string[];
  questions_to_ask: string[];
};

export default function InterviewPage() {
  const { data, isLoading, isError } = useJobs();
  const jobs = data?.jobs ?? [];
  const [jobId, setJobId] = useState('');
  const [busy, setBusy] = useState(false);
  const [prep, setPrep] = useState<Prep | null>(null);

  async function generate() {
    if (!jobId || busy) return;
    setBusy(true);
    setPrep(null);
    const id = toast.loading('Preparing your interview…');
    try {
      const res = await fetch('/api/interview/prep', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jobId }),
      });
      const json = await res.json().catch(() => ({ success: false }));
      if (!json.success) {
        toast.error(json.error ?? 'Failed to generate.', { id });
      } else {
        setPrep(json.prep as Prep);
        toast.success('Interview prep ready.', { id });
      }
    } catch {
      toast.error('Failed to generate.', { id });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mx-auto max-w-3xl px-5 py-10 sm:px-8">
      <PageHeader
        eyebrow="After you apply"
        title="Interview prep"
        description="Likely questions for a specific role, with answers grounded in your real experience — plus themes to revise and sharp questions to ask back."
      />

      {isError ? (
        <EmptyState icon={MessagesSquare} title="Couldn't load jobs" description="Please try again in a moment." />
      ) : isLoading ? (
        <Skeleton className="h-12 w-full" />
      ) : jobs.length === 0 ? (
        <EmptyState icon={MessagesSquare} title="No jobs yet" description="Run the agent first — then prepare for the roles you applied to." />
      ) : (
        <div className="flex flex-col gap-3 sm:flex-row">
          <select
            value={jobId}
            onChange={(e) => setJobId(e.target.value)}
            className="flex-1 rounded-md border border-border bg-card px-3 py-2 text-sm text-foreground"
            aria-label="Choose a job"
          >
            <option value="">Choose a role…</option>
            {jobs.map((j) => (
              <option key={j.id} value={j.id}>
                {j.title} — {j.company}
              </option>
            ))}
          </select>
          <Button disabled={!jobId || busy} onClick={generate}>
            {busy ? 'Preparing…' : 'Generate prep'}
          </Button>
        </div>
      )}

      {prep && (
        <div className="mt-8 space-y-8">
          <section>
            <h2 className="font-display text-lg">Likely questions</h2>
            <ul className="mt-3 space-y-4">
              {prep.questions.map((q, i) => (
                <li key={i} className="rounded-xl border border-border bg-card p-4">
                  <p className="font-medium text-foreground">{q.question}</p>
                  <p className="mt-1 text-xs text-muted-foreground">{q.rationale}</p>
                  <p className="mt-2 whitespace-pre-line text-sm text-foreground/90">{q.suggested_answer}</p>
                </li>
              ))}
            </ul>
          </section>

          {prep.themes?.length > 0 && (
            <section>
              <h2 className="font-display text-lg">Themes to revise</h2>
              <ul className="mt-3 list-disc space-y-1 pl-5 text-sm text-foreground/90">
                {prep.themes.map((t, i) => <li key={i}>{t}</li>)}
              </ul>
            </section>
          )}

          {prep.questions_to_ask?.length > 0 && (
            <section>
              <h2 className="font-display text-lg">Questions to ask them</h2>
              <ul className="mt-3 list-disc space-y-1 pl-5 text-sm text-foreground/90">
                {prep.questions_to_ask.map((t, i) => <li key={i}>{t}</li>)}
              </ul>
            </section>
          )}
        </div>
      )}
    </div>
  );
}
