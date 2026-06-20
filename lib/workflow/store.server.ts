import 'server-only';
import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { createDrizzlePostgresWorkflowStore } from '@tanstack/workflow-store-drizzle-postgres';

/**
 * Durable-execution store for TanStack Workflow, backed by the same Postgres
 * (Supabase) as the app. Its tables are created by the package migration
 * (node_modules/@tanstack/workflow-store-drizzle-postgres/migrations/…),
 * already applied to the database.
 */
const globalForWf = globalThis as unknown as {
  wfStore?: ReturnType<typeof createDrizzlePostgresWorkflowStore>;
};

function build() {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error('DATABASE_URL is not set');
  const pool = new Pool({ connectionString });
  const db = drizzle(pool);
  return createDrizzlePostgresWorkflowStore({ db });
}

export const workflowStore = globalForWf.wfStore ?? build();
if (process.env.NODE_ENV !== 'production') globalForWf.wfStore = workflowStore;
