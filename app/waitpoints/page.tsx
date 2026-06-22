'use client';

import { useState } from 'react';
import { BellRing } from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { useWaitpoints, type Waitpoint } from '@/lib/api';
import { PageHeader } from '@/components/ui/page-header';
import { EmptyState } from '@/components/ui/empty-state';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';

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
  CONFIRM_SUBMIT: 'Confirm submit',
};

function promptText(prompt: unknown): string | null {
  if (prompt && typeof prompt === 'object') {
    const p = prompt as Record<string, unknown>;
    const v = p.summary ?? p.label ?? p.question ?? p.text;
    if (typeof v === 'string') return v;
  }
  return null;
}

export default function WaitpointsPage() {
  const { data, isLoading, isError } = useWaitpoints();
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState<string | null>(null);
  const waitpoints = data?.waitpoints ?? [];

  async function resolve(wp: Waitpoint) {
    if (busy) return;
    setBusy(wp.id);
    const id = toast.loading('Resolving…');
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
        toast.success('Resolved — the run can continue.', { id });
      }
      await queryClient.invalidateQueries({ queryKey: ['waitpoints'] });
    } catch {
      toast.error('Failed to resolve.', { id });
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="mx-auto max-w-3xl px-5 py-10 sm:px-8">
      <PageHeader
        eyebrow="Human-in-the-loop"
        title="Waitpoints"
        description="Where the agent paused for a one-tap human action. Nothing is submitted in a browser without your commit."
      />

      {isError ? (
        <EmptyState icon={BellRing} title="Couldn't load waitpoints" description="Please try again in a moment." />
      ) : isLoading ? (
        <div className="space-y-2">
          {Array.from({ length: 3 }).map((_, i) => <Skeleton key={i} className="h-20 w-full" />)}
        </div>
      ) : waitpoints.length === 0 ? (
        <EmptyState icon={BellRing} title="Nothing waiting on you" description="Open waitpoints will appear here when the agent needs a decision." />
      ) : (
        <ul className="space-y-3">
          {waitpoints.map((wp) => {
            const detail = promptText(wp.prompt);
            return (
              <li
                key={wp.id}
                className="flex items-start justify-between gap-4 rounded-xl border border-border bg-card p-4"
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <Badge variant={wp.kind === 'SOLVE_CAPTCHA' ? 'destructive' : 'default'}>
                      {KIND_LABEL[wp.kind] ?? wp.kind}
                    </Badge>
                    <span className="text-xs text-muted-foreground">
                      {new Date(wp.created_at).toLocaleString('en', { dateStyle: 'medium', timeStyle: 'short' })}
                    </span>
                  </div>
                  <p className="mt-1.5 truncate text-sm text-foreground">{detail ?? `Job ${wp.job_key}`}</p>
                  {detail && <p className="truncate text-xs text-muted-foreground">Job {wp.job_key}</p>}
                </div>
                <Button size="sm" disabled={busy === wp.id} onClick={() => resolve(wp)}>
                  {ACTION_LABEL[wp.kind] ?? 'Resolve'}
                </Button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
