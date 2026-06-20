'use client';

import { useCallback, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';

/** Triggers an agent run with toast feedback and cache invalidation. Shared by
 * the top-bar button, the Overview hero, and the command palette. */
export function useRunAgent() {
  const queryClient = useQueryClient();
  const [running, setRunning] = useState(false);

  const run = useCallback(async () => {
    if (running) return;
    setRunning(true);
    const id = toast.loading('Agent running — sourcing & drafting…');
    try {
      const res = await fetch('/api/run-agent', { method: 'POST' });
      const data = await res
        .json()
        .catch(() => ({ success: false, error: `Request failed (${res.status})` }));
      if (data.success === false) {
        toast.error(data.error?.includes('already') ? 'A run is already in progress.' : 'Run failed.', { id });
      } else if (data.llm_configured === false) {
        toast.warning('Add an API key in Settings so the agent can score and draft.', { id });
      } else {
        toast.success(
          data.status === 'PARTIAL'
            ? 'Paused — resumes on the next run.'
            : `Run complete · ${data.stats?.generated ?? 0} drafted`,
          { id },
        );
      }
      await queryClient.invalidateQueries();
    } catch {
      toast.error('Run failed.', { id });
    } finally {
      setRunning(false);
    }
  }, [running, queryClient]);

  return { run, running };
}
