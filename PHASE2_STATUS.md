# Phase 2 Status — Production-Readiness Update

**Date:** 2026-07-13  
**Branch:** `production-hardening/2026-07-phase0`  
**Commits:** Phase 0, Phase 1, Phase 2

## Completed work

### Phase 0 — Security hardening
- Removed exposed `.env.local` and `worker/.env` from working tree.
- Hardened `.gitignore` to block `.env` files while whitelisting `.env.example` templates.
- Created `.env.example` and `worker/.env.example`.
- Removed hardcoded local identity (`email`, `name`, `/Users/zina`) from source, scripts, and plists.
- `lib/local-mode.ts` now validates `NEXUS_LOCAL_USER_EMAIL`/`NAME` at runtime via lazy accessors.
- `mac-app/run-local-stack.sh` and `mac-app/nexus-desktop-service.sh` require identity env vars.
- `mac-app/com.nexus.agent-cron.plist` no longer hardcodes `HOME`.
- `app/api/worker/gmail-debug/route.ts` now uses `checkWorkerAuth()` for timing-safe comparison.
- `autoSubmit` defaults to false:
  - `lib/apply/run.ts` creates `CONFIRM_SUBMIT` waitpoints as `OPEN` unless `auto_submit` is true.
  - `app/api/worker/apply-tasks/claim/route.ts` and `app/api/worker/queue/route.ts` read `auto_submit` from preferences.
  - `worker/src/index.ts` only submits when `autoSubmit` or `readyToSubmit` is true and the form is complete.
- Created `docs/CREDENTIAL_ROTATION_CHECKLIST.md`.

### Phase 1 — Worker reliability, TypeScript, lint, dead code
- `LOCAL_USER_EMAIL`/`LOCAL_USER_NAME` changed to lazy accessors so Next.js build no longer fails when identity env vars are unset.
- `lib/auth.ts` updated to call the lazy accessors.
- Fixed `app/applications/waitpoints-panel.tsx` setState-during-render warning by switching to `useRef`.
- Removed broken, unwired `worker/src/modules/portal-adapter.ts` and `worker/src/modules/portal-adapters/` dead code.

### Phase 2 — CI, tests, verification
- Added `typecheck`, `typecheck:worker`, `test`, `test:worker`, `verify` scripts to `package.json`.
- Added `typecheck`, `lint`, `test` scripts to `worker/package.json`.
- Created `.github/workflows/ci.yml` with typecheck, lint, build, test, audit, and secret-scan gates.
- Added `lib/worker-auth.test.ts`, `lib/local-mode.test.ts`, `lib/auth.test.ts`.
- Fixed `npm test` glob pattern so all test files are discovered.

## Verification results

| Check | Command | Result |
|-------|---------|--------|
| Root typecheck | `npx tsc --noEmit` | ✅ pass |
| Worker typecheck | `cd worker && npx tsc --noEmit` | ✅ pass |
| Lint | `npm run lint` | ✅ 0 errors, 26 warnings |
| Build | `NEXUS_LOCAL_MODE=true NEXT_PUBLIC_NEXUS_LOCAL_MODE=true npm run build` | ✅ pass |
| Full verify | `npm run verify` | ✅ pass |
| Tests | `npm test` | ✅ 171 tests, 0 failures |

## Updated production-readiness score

- **Before:** ~50–60%
- **After Phases 0–2:** **~70%**

The biggest remaining risks are now functional correctness and runtime reliability of the browser automation pipeline, rather than exposed secrets or broken builds.

## Remaining blockers (in priority order)

### Critical
1. **Credentials still need rotation.** The OpenRouter key and Skyvern JWT are no longer in the working tree, but the user must rotate them at the providers. Use `docs/CREDENTIAL_ROTATION_CHECKLIST.md`.
2. **Database unique constraint on `ApplyTask`** is still on `apply_run_id, job_id` instead of `user_id, job_id` (risk: duplicate active tasks).
3. **SQL injection in `mac-app/apply-local-migrations.sh`** still interpolates migration filename into SQL.

### High
4. **Database migration baseline** uses `npx prisma db push` for fresh installs (not reproducible).
5. **Worker state is in-memory only** (provider health, Browserbase circuit breaker, Skyvern cooldown). Lost on restart.
6. **No graceful shutdown** in worker; in-flight submissions may be interrupted.
7. **No worker tests** and no integration tests for command API or queue.
8. **Unstructured logging** (151 `console.log/error/warn` calls across 66 files).
9. **Browser automation portal-specific logic** is unverified (CV upload, multi-step forms, submit confirmation).
10. **`recordCost`/`persistLog` silently swallow errors** in `lib/budget.ts` and `lib/ai-tasks.ts`.
11. **`app/api/worker/connector-import` CORS `*`** is broad; browser-extension token policy should be documented.

### Medium
12. **No ready/metrics endpoint** beyond basic health.
13. **No log rotation / structured logger**.
14. **Hardcoded model prices and intelligence estimates** in `lib/budget.ts`/`lib/ai-tasks.ts`.
15. **No installation/upgrade/rollback guide** beyond README/AGENTS.md.
16. **Many UI pages and controls** have not been end-to-end smoke-tested.
17. **26 lint warnings** remain (unused imports/variables). They are not blockers but indicate dead code.

### Low
18. `docs/NEXUS_V2_ARCHITECTURE.md` and `worker/README.md` still reference legacy cloud/Railway.
19. `mac-app/docker-compose.local.yml` still references Postgres.
20. `worker/Dockerfile` and `worker/railway.json` are legacy artifacts.

## Recommended next steps (Phases 3–9)

1. **Phase 3: Database integrity & migrations** (fix unique constraint, SQL injection, migration baseline).
2. **Phase 4: Worker reliability** (persist state, graceful shutdown, memory limits for 8 GB Mac).
3. **Phase 5: Browser automation** (fixtures, human waitpoints, submit verification, CV upload).
4. **Phase 6: AI/budget observability** (structured logging, cost/log failure handling, model price refresh).
5. **Phase 7: Packaging/docs** (install guide, upgrade/rollback, remove legacy docs).
6. **Phase 8: UI/UX smoke test** (verify every page and control is wired).

## Request for approval

Phases 0–2 are complete. I recommend a short review of the current branch, then proceeding with **Phase 3 (database integrity)** next, since it has the most remaining critical blockers and is a prerequisite for reliable worker behavior.

Please approve continuation or let me know if you want to reprioritize.
