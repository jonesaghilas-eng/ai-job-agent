-- Nexus accesses Postgres through its server-side DATABASE_URL. The public
-- Supabase REST roles must never be able to enumerate durable worker state.
-- The database owner/service connection used by Nexus bypasses these policies.

DO $$
DECLARE
  table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY[
    'User', 'ApiKey', 'AgentRun', 'Job', 'Application', 'AiLog',
    'JobEvent', 'Waitpoint', 'SubmissionIntent', 'ApplyRun', 'ApplyTask',
    'ProfileNode', 'RunCost', 'DeadLetter', 'SourceRun'
  ]
  LOOP
    IF to_regclass(format('public.%I', table_name)) IS NOT NULL THEN
      EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', table_name);
    END IF;
  END LOOP;
END $$;

-- No anon/authenticated policies are intentional. User-facing data access goes
-- through authenticated Nexus API routes, which apply tenant scoping centrally.
