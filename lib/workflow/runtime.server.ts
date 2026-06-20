import 'server-only';
import { defineWorkflowRuntime, cron } from '@tanstack/workflow-runtime';
import { workflowStore } from './store.server';
import { agentWorkflow } from './agent-workflow';

/**
 * Workflow runtime: registers the durable agent workflow and its daily schedule.
 * Materialized + swept by /api/workflow/sweep (Vercel Cron).
 */
export const workflowRuntime = defineWorkflowRuntime({
  store: workflowStore,
  workflows: {
    'agent-sweep': {
      load: async () => agentWorkflow,
      schedules: [
        {
          id: 'agent-sweep-daily',
          schedule: cron('0 7 * * *'),
          overlapPolicy: 'skip',
          input: { maxFetch: 10, maxDraft: 3 },
        },
      ],
    },
  },
});
