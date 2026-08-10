-- nexus:add-column ApplyTask prepare_only INTEGER NOT NULL DEFAULT 0

BEGIN IMMEDIATE;

-- The column is added idempotently by the nexus:add-column directive above.
-- This migration marks the schema version where prepare-only runs are durable.

COMMIT;
