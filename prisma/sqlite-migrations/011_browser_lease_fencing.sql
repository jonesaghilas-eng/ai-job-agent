-- Make the browser profile lease a real fencing primitive. A row id is stable
-- across acquisitions and therefore cannot fence a crashed/stale worker. The
-- secret fence token is rotated and the generation is incremented on every
-- successful ACQUIRE; every later mutation must compare both values.

BEGIN IMMEDIATE;

ALTER TABLE "BrowserLease" ADD COLUMN "fence_token" TEXT;
ALTER TABLE "BrowserLease" ADD COLUMN "generation" INTEGER NOT NULL DEFAULT 0
  CHECK ("generation" >= 0);

-- Existing runtimes intentionally do not know these tokens. Their next renew
-- therefore fails closed and a fresh ACQUIRE must rotate to generation 1.
UPDATE "BrowserLease"
SET "fence_token" = lower(hex(randomblob(32)))
WHERE "fence_token" IS NULL OR length("fence_token") < 32;

CREATE UNIQUE INDEX "BrowserLease_fence_token_key"
ON "BrowserLease"("fence_token");

-- SQLite cannot add a NOT NULL column without a static default. These triggers
-- enforce the equivalent invariant after the one-time backfill above.
CREATE TRIGGER "BrowserLease_fence_token_insert_guard"
BEFORE INSERT ON "BrowserLease"
WHEN NEW."fence_token" IS NULL OR length(NEW."fence_token") < 32
BEGIN
  SELECT RAISE(ABORT, 'BrowserLease fence_token is required');
END;

CREATE TRIGGER "BrowserLease_fence_token_update_guard"
BEFORE UPDATE OF "fence_token" ON "BrowserLease"
WHEN NEW."fence_token" IS NULL OR length(NEW."fence_token") < 32
BEGIN
  SELECT RAISE(ABORT, 'BrowserLease fence_token is required');
END;

COMMIT;
