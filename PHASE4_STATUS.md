# Phase 4 Status — Worker Reliability & Observability

**Date:** 2026-07-13  
**Branch:** `production-hardening/2026-07-phase0`  
**Phase 4 commits:**
- `ca9ce74` — Phase 4.1: worker runtime state persistence
- `49d0f4c` — Phase 4.2: worker graceful shutdown
- `670a5a1` — Phase 4.3: worker integration tests
- `67b679e` — Phase 4.4: structured logging for worker
- `37b618b` — Phase 4.5: worker health/metrics endpoints
- `7744243` — Phase 4.6: surface recordCost/persistLog failures

## What changed

### 4.1 Persist worker runtime state
- Added `WorkerState` table (`prisma/schema.prisma` + migration `006_worker_state.sql`) with `key`, `value`, `updated_at`.
- Added `app/api/worker/state/route.ts` for GET/POST/DELETE worker state.
- Added `worker/src/modules/worker-state.ts` with in-memory cache + debounced write-through to API.
- Persisted:
  - `skyvern:cooldown` and `skyvern:runs` in `worker/src/modules/skyvern.ts`
  - `stagehand:cooldown` in `worker/src/modules/stagehand.ts`
  - `browserbase:cooldown` in `worker/src/modules/browser-session.ts`
- `worker/src/index.ts` calls `initWorkerState()` before the main loop.

### 4.2 Graceful shutdown
- Added `shuttingDown` flag, `inFlight` counter, and `shutdown()` function in `worker/src/index.ts`.
- `SIGTERM`/`SIGINT` handlers stop new work, wait for in-flight jobs up to `NEXUS_SHUTDOWN_TIMEOUT_MS` (default 30s), close shared session, flush worker state, flush reports, then exit.
- `LOGIN_MODE` is protected and only exits on context close.
- Added `worker/src/index.shutdown.test.ts`.

### 4.3 Worker integration tests
- Added `worker/src/integration.test.ts` covering:
  - Restart cooldown reload (Skyvern, Stagehand, Browserbase)
  - Crash recovery / task reclaim
  - Queue claiming via `/api/worker/apply-tasks/claim`
  - Duplicate prevention (Skyvern rerun and claim distinctness)
- Updated `worker/src/modules/worker-state.test.ts` with hydration tests.

### 4.4 Structured logging
- Added `worker/src/modules/logger.ts` with JSON output, log levels, and 5 MB size rotation (10 files).
- Replaced key `console.*` calls in `worker/src/index.ts`, `skyvern.ts`, `stagehand.ts`, `browser-session.ts`, and `reporter.ts` with structured logger calls.
- Added `worker/src/modules/logger.test.ts`.

### 4.5 Worker readiness and metrics
- Added `lib/worker-health.ts` with `getWorkerHealth`, `getWorkerMetrics`, and `postWorkerMetrics`.
- Added `app/api/worker/health/route.ts` and `app/api/worker/metrics/route.ts`.
- Added `worker/src/modules/health.ts` with `reportWorkerMetrics()`.
- `worker/src/index.ts` reports metrics periodically and after each tick.
- Added `lib/worker-health.test.ts` and `worker/src/modules/health.test.ts`.

### 4.6 Surface recordCost/persistLog failures
- Added `lib/logger.ts` (app-level structured logger with rotation).
- Updated `lib/budget.ts` `recordCost` to return `{ ok, usd, error? }` and log structured warnings on failure.
- Updated `lib/ai-tasks.ts` `persistLog` to log unknown Prisma errors and create `DeadLetter` rows.
- Added `lib/budget.test.ts` and `lib/ai-tasks.test.ts`.

## Final verification results

| Check | Result |
|-------|--------|
| `npm run verify` (root) | ✅ pass (25 ESLint warnings, 0 errors) |
| `npm test` (root) | ✅ 192 tests passed, 0 failures |
| `worker npm run typecheck` | ✅ pass |
| `worker npm test` | ✅ 20 tests passed, 0 failures |

## Exact files changed in Phase 4

- `app/api/worker/health/route.ts`
- `app/api/worker/metrics/route.ts`
- `app/api/worker/state/route.ts`
- `lib/ai-tasks.test.ts`
- `lib/ai-tasks.ts`
- `lib/budget.test.ts`
- `lib/budget.ts`
- `lib/logger.ts`
- `lib/worker-health.test.ts`
- `lib/worker-health.ts`
- `prisma/schema.prisma`
- `prisma/sqlite-migrations/006_worker_state.sql`
- `worker/src/index.shutdown.test.ts`
- `worker/src/index.ts`
- `worker/src/integration.test.ts`
- `worker/src/modules/health.test.ts`
- `worker/src/modules/health.ts`
- `worker/src/modules/logger.test.ts`
- `worker/src/modules/logger.ts`
- `worker/src/modules/reporter.ts`
- `worker/src/modules/skyvern.ts`
- `worker/src/modules/stagehand.ts`
- `worker/src/modules/browser-session.ts`
- `worker/src/modules/worker-state.test.ts`
- `worker/src/modules/worker-state.ts`

## Updated production-readiness score

- **After Phase 4:** **~85%**

The worker now survives restarts, shuts down gracefully, logs structured events, exposes metrics, and no longer silently swallows cost/log failures. The remaining risks are smaller and mostly operational or domain-specific.

## Remaining production blockers

### Critical
1. Credential rotation for OpenRouter, Skyvern, and any other provider keys. Checklist in `docs/CREDENTIAL_ROTATION_CHECKLIST.md`.

### High
2. Browser automation portal-specific logic is unverified in production (CV upload, multi-step forms, submit confirmation on LinkedIn, Workday, Teamtailor, etc.).
3. No real-world integration test of the full apply pipeline end-to-end.
4. `app/api/worker/connector-import` CORS `*` is broad and should be tightened/documented.

### Medium
5. Hardcoded model prices and intelligence estimates in `lib/budget.ts` and `lib/ai-tasks.ts` should be refreshed from OpenRouter at least daily.
6. No log rotation for the app-level `lib/logger.ts` beyond a single 5 MB backup.
7. No dedicated UI for worker status/metrics or alert on repeated failures.
8. 25 pre-existing lint warnings remain.

### Low
9. Legacy cloud/Railway/Vercel references in docs and `worker/Dockerfile`.

## Recommended Phase 5 plan

After Phase 4 the app is stable enough to shift from checklist-driven hardening to usage-driven feature work. Suggested Phase 5 (only when you approve):

1. **Run a real apply run end-to-end** and capture the first failures from actual portals.
2. **Fix the top 3 portal-specific blockers** that appear during real usage.
3. **Add per-run and per-day budget kill-switches** based on actual cost data.
4. **Refresh model prices/capabilities** from OpenRouter daily and cache in `.nexus-local/openrouter-prices.json`.
5. **Build one user-facing feature** that makes the worker/agent output more useful (e.g., better dashboard, failure summary, or apply run analytics).

I do not recommend continuing the phase-style infrastructure work until Phase 5 has delivered concrete value from real usage.

## Stop

Phase 4 is complete. I will not begin Phase 5 until you explicitly approve it.
